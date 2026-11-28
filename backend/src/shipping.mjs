// Expéditions par Boxtal, en Sandbox uniquement : points relais de la boutique, bordereaux fictifs
// achetés depuis STUDIO, suivi automatique (webhooks signés, relève de secours), notifications et
// simulation des tarifs. Voir docs/BOXTAL.md.
//
// Règles :
// - Jamais deux achats pour une commande : la ligne du bordereau est réservée en base AVANT l'appel
//   (index unique partiel : un seul bordereau actif par commande, même avec deux appareils).
// - Une réponse perdue (réseau, délai, 5xx…) laisse le bordereau « à vérifier » : il n'est JAMAIS
//   racheté automatiquement. Il est tranché par un webhook Boxtal portant son identifiant externe, ou
//   par le fondateur sous Face ID après contrôle dans Boxtal.
// - Aucune donnée de client dans les tables, les journaux, Discord ou l'iPhone : les coordonnées sont
//   déchiffrées en mémoire au moment du bordereau seulement. Le bordereau (PDF) n'est ni stocké ni
//   mis en cache : son lien est demandé à Boxtal à chaque ouverture, sous Face ID.
import { all, audit, batch, fail, getSettings, iso, one, pad4, randomCode, sql, uuid } from './lib.mjs';
import { BoxtalError, OFFER, POINT_CODE, boxtalStatus, carrierName } from './boxtal.mjs';
import { openContact, openPayload, sealPayload } from './security.mjs';
import { emailReady, validEmail } from './email.mjs';
import { intentStatement } from './intents.mjs';
import { trackingUpdate } from './operations.mjs';
import { COST, fits } from './budget.mjs';

export const SEARCH_TTL = 6 * 3600; // recherche de points relais gardée 6 h
export const POINT_TTL = 24 * 3600; // point accepté au devis et au paiement s'il a été vu depuis moins de 24 h
export const REQUEST_STALE = 120; // bordereau « en cours » depuis 2 min : l'issue de l'appel est inconnue
export const POLL_EVERY = 600; // relève de secours du suivi : 10 min au plus souvent
const ACTIVE = ['requesting', 'uncertain', 'created', 'cancel_requested'];
const SETTING_KEYS = ['boxtal_mode', 'boxtal_offer_relay', 'boxtal_offer_home', 'boxtal_parcel', 'boxtal_label_format', 'boxtal_content'];
const LABEL_FORMATS = ['PDF_A4', 'PDF_10x15'];
const text = (v, max = 120) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, max) : null);
const orderName = (o) => (!o ? 'essai' : o.number ? pad4(o.number) : o.reference);

// ---------- points relais ----------
export const relayId = (offer, code) => `bx.${offer}.${code}`;
export function parseRelayId(id) {
  const m = /^bx\.([A-Z]{4}-[A-Za-z0-9]{2,40})\.([A-Za-z0-9_-]{1,30})$/.exec(String(id ?? ''));
  return m ? { offer: m[1], code: m[2] } : null;
}
const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
const HOUR = /^([01]\d|2[0-3]):[0-5]\d$/;
// Horaires Boxtal : {MONDAY: [{openingTime, closingTime}], …}. null : inconnus (Colissimo n'en donne
// aucun) ; [] pour un jour : fermé ce jour-là.
function openingDays(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const days = [];
  let known = false;
  for (const day of DAYS) {
    const list = raw[day];
    if (!Array.isArray(list)) continue;
    known = true;
    days.push({ day, periods: list.filter((p) => HOUR.test(p?.openingTime ?? '') && /^([01]\d|2[0-3]):[0-5]\d$|^24:00$|^23:59$/.test(p?.closingTime ?? ''))
      .slice(0, 4).map((p) => ({ open: p.openingTime, close: p.closingTime })) });
  }
  return known ? days : null;
}
// Point Boxtal → point SAYLESS (forme du contrat, plus position, horaires et distance pour une carte).
export function pointFromBoxtal(offer, entry) {
  const p = entry?.parcelPoint ?? entry?.parcelpoint;
  if (!p || typeof p.code !== 'string' || !POINT_CODE.test(p.code)) return null;
  const loc = p.location ?? {};
  const lat = Number(loc.position?.latitude);
  const lng = Number(loc.position?.longitude);
  const street = text([loc.number, loc.street].filter((x) => typeof x === 'string' && x.trim()).join(' '));
  const distance = Number(entry?.distanceFromSearchLocation);
  return { id: relayId(offer, p.code), name: text(p.name) ?? 'Point relais', network: carrierName(offer), line1: street,
    postcode: text(loc.postalCode, 10), city: text(loc.city, 80), country: text(loc.countryIsoCode, 2) ?? 'FR', open: p.status !== 'UNAVAILABLE',
    position: Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
      ? { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 } : null,
    opening_days: openingDays(p.openingDays), distance_m: Number.isFinite(distance) && distance >= 0 ? Math.round(distance) : null };
}

const noteRelay = (db, ok, code = null, now) => [
  sql(db, `UPDATE settings SET value = ? WHERE key = 'relay_last_ok_at'`, ok ? String(now) : ''),
  sql(db, `UPDATE settings SET value = ? WHERE key = 'relay_last_error'`, ok ? '' : `${code}:${now}`),
];

// Fournisseur de points relais de la boutique (deps.relays) : Boxtal, offre « point relais » choisie
// dans STUDIO. Recherche gardée 6 h par offre, pays et code postal (aucune adresse de client) ; point
// accepté au devis et au paiement s'il a été renvoyé par Boxtal depuis moins de 24 h. Boxtal
// injoignable : dernière liste de moins de 24 h servie, sinon relay_unavailable (la boutique désactive
// le relais, sans basculer seule vers le domicile).
export function boxtalRelays(env, deps) {
  const settingsOf = async (given) => given ?? (await getSettings(env.db));
  return {
    async search(postcode, { country = 'FR', settings: given = null } = {}) {
      const settings = await settingsOf(given);
      if (!boxtalStatus(env, settings).ready || !deps.boxtal) throw fail('relay_unavailable');
      const offer = settings.boxtal_offer_relay;
      if (!OFFER.test(offer ?? '')) throw fail('relay_unavailable');
      const key = `${offer}|${country}|${postcode}`;
      const now = deps.now();
      const cached = await one(env.db, 'SELECT ids, fetched_at FROM relay_searches WHERE key = ?', key);
      if (cached && now - cached.fetched_at < SEARCH_TTL) return JSON.parse(cached.ids);
      let points;
      try {
        points = (await deps.boxtal.parcelPoints({ offer, postcode, country })).map((e) => pointFromBoxtal(offer, e)).filter(Boolean).slice(0, 30);
      } catch (error) {
        const code = error instanceof BoxtalError ? `${error.kind}${error.status ? `_${error.status}` : ''}` : 'erreur';
        await batch(env.db, noteRelay(env.db, false, code, now)).catch(() => {});
        if (cached && now - cached.fetched_at < POINT_TTL) return JSON.parse(cached.ids);
        throw fail('relay_unavailable');
      }
      const list = JSON.stringify(points);
      await batch(env.db, [
        sql(env.db, `INSERT INTO relay_searches (key, ids, fetched_at) VALUES (?, ?, ?)
          ON CONFLICT (key) DO UPDATE SET ids = excluded.ids, fetched_at = excluded.fetched_at`, key, list, now),
        ...points.map((p) => sql(env.db, `INSERT INTO relay_points (id, offer, code, snapshot, seen_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET snapshot = excluded.snapshot, seen_at = excluded.seen_at`, p.id, offer, parseRelayId(p.id).code, JSON.stringify(p), now)),
        ...noteRelay(env.db, true, null, now),
      ]);
      return points;
    },
    async find(id) {
      if (!parseRelayId(id)) return null;
      const settings = await getSettings(env.db);
      if (!boxtalStatus(env, settings).ready) throw fail('relay_unavailable');
      const row = await one(env.db, 'SELECT snapshot, seen_at FROM relay_points WHERE id = ?', id);
      if (!row || deps.now() - row.seen_at > POINT_TTL) return null;
      return JSON.parse(row.snapshot);
    },
  };
}

// Cache des points relais : recherches de plus d'un jour et points non revus depuis 7 jours effacés.
export async function pruneRelayCache(env, deps) {
  const now = deps.now();
  const done = await batch(env.db, [sql(env.db, 'DELETE FROM relay_searches WHERE fetched_at < ?', now - 86400),
    sql(env.db, 'DELETE FROM relay_points WHERE seen_at < ?', now - 7 * 86400)]);
  return done.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}

// ---------- réglages d'expédition ----------
export function normalizePhone(value, country = 'FR') {
  let v = String(value ?? '').replace(/[\s.()-]/g, '');
  if (v.startsWith('00')) v = `+${v.slice(2)}`;
  if (country === 'FR' && /^0[1-9]\d{8}$/.test(v)) v = `+33${v.slice(1)}`;
  return /^\+[1-9]\d{7,14}$/.test(v) ? v : null;
}
export function parseParcel(raw) {
  let p;
  try {
    p = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  const w = Number(p?.weight_kg);
  const dims = ['length_cm', 'width_cm', 'height_cm'].map((k) => Number(p?.[k]));
  if (!(w > 0 && w <= 30) || dims.some((d) => !(Number.isInteger(d) && d >= 1 && d <= 150))) return null;
  return { weight_kg: Math.round(w * 1000) / 1000, length_cm: dims[0], width_cm: dims[1], height_cm: dims[2] };
}
function senderFrom(body) {
  const s = { first_name: text(body?.first_name, 40), last_name: text(body?.last_name, 40), company: text(body?.company, 60),
    email: typeof body?.email === 'string' ? body.email.trim().slice(0, 120) : null, phone: normalizePhone(body?.phone),
    street: text(body?.street, 120), line2: text(body?.line2, 120), postcode: text(body?.postcode, 5), city: text(body?.city, 60), country: 'FR' };
  if (!s.first_name || !s.last_name) throw fail('invalid_request', { field: 'sender_name' });
  if (!validEmail(s.email ?? '')) throw fail('invalid_request', { field: 'sender_email' });
  if (!s.phone) throw fail('invalid_request', { field: 'sender_phone' });
  if (!s.street || !/^\d{5}$/.test(s.postcode ?? '') || !s.city) throw fail('invalid_request', { field: 'sender_address' });
  return s;
}
// Expéditeur chiffré (PII_KEY, lié à son usage) : coordonnées du fondateur, jamais en clair en base.
export async function readSender(env, settings) {
  if (!settings.boxtal_sender) return null;
  try {
    return await openPayload(env, settings.boxtal_sender, 'sender:boxtal');
  } catch {
    return null;
  }
}

// ---------- bordereaux ----------
const ERROR_TEXTS = {
  interrupted: 'L’appel à Boxtal a été interrompu : la demande a peut-être été prise en compte.',
  timeout: 'Boxtal n’a pas répondu à temps : la demande a peut-être été prise en compte.',
  network: 'Connexion à Boxtal interrompue : la demande a peut-être été prise en compte.',
  invalid_response: 'Réponse de Boxtal illisible : la demande a peut-être été prise en compte.',
  auth: 'Clés Boxtal Sandbox refusées : vérifie les clés de l’application API v3 du compte Sandbox.',
  rate_limited: 'Trop de demandes envoyées à Boxtal : réessaie dans quelques minutes. Rien n’a été acheté.',
  not_sent: 'Demande non envoyée (limite de l’invocation atteinte) : rien n’a été acheté, réessaie.',
  recipient_phone: 'Téléphone du client absent ou invalide pour le transporteur.',
  recipient_email: 'E-mail du client absent ou invalide pour le transporteur.',
  recipient_address: 'Adresse de livraison incomplète.',
  contact_missing: 'Coordonnées du client absentes (lien 1.0 ou import) : bordereau à faire dans Boxtal.',
  relay_not_boxtal: 'Point relais choisi avant le raccordement à Boxtal : bordereau à faire dans Boxtal.',
  founder_absent: 'Absent chez Boxtal selon ta vérification : un nouveau bordereau peut être demandé.',
  exists_after_all: 'Boxtal a confirmé ce bordereau alors qu’un autre est actif : annule l’un des deux dans Boxtal.',
  cancel_refused: 'Annulation refusée par Boxtal (colis peut-être déjà déposé).',
};
export function labelErrorText(code, field) {
  if (!code) return null;
  if (ERROR_TEXTS[code]) return ERROR_TEXTS[code];
  return field ? `Boxtal refuse la demande (champ « ${field} », code ${code}).` : `Boxtal refuse la demande (code ${code}).`;
}
const TRACKING_TEXTS = { ANNOUNCED: 'Bordereau prêt, colis pas encore déposé', SHIPPED: 'Colis déposé', IN_TRANSIT: 'En transit',
  OUT_FOR_DELIVERY: 'En cours de livraison', FAILED_ATTEMPT: 'Livraison manquée', REACHED_DELIVERY_PICKUP_POINT: 'Arrivé au point relais',
  DELIVERED: 'Livré', RETURNED: 'Retourné à l’expéditeur', EXCEPTION: 'Incident de transport' };

export function labelView(row, { boxtalReady = false } = {}) {
  if (!row) return null;
  const transit = ['SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT', 'REACHED_DELIVERY_PICKUP_POINT', 'DELIVERED', 'RETURNED'].includes(row.tracking_status);
  return { id: row.id, purpose: row.purpose ?? 'order', attempt: row.attempt, state: row.state, mode: row.mode, method: row.method, offer: row.offer, carrier: carrierName(row.offer),
    external_id: row.external_id, boxtal_id: row.boxtal_id, boxtal_status: row.boxtal_status,
    price_ht_cents: row.price_ht_cents, price_ttc_cents: row.price_ht_cents === null ? null : Math.round(row.price_ht_cents * 1.2),
    documents: Boolean(row.documents_at), requested_at: iso(row.requested_at), updated_at: iso(row.updated_at),
    tracking: row.tracking_status ? { status: row.tracking_status, text: TRACKING_TEXTS[row.tracking_status] ?? row.tracking_status,
      number: row.tracking_number, url: row.tracking_url, at: row.tracking_at ? iso(row.tracking_at) : null, final: Boolean(row.final) } : null,
    error: row.error_code ? { code: row.error_code, field: row.error_field, text: labelErrorText(row.error_code, row.error_field) } : null,
    actions: { document: boxtalReady && row.state === 'created', refresh: boxtalReady && ['created', 'cancel_requested'].includes(row.state) && !row.final,
      cancel: boxtalReady && row.state === 'created' && !transit && !row.final, decide: row.state === 'uncertain' } };
}
export async function latestLabel(db, orderId) {
  return one(db, 'SELECT * FROM shipping_labels WHERE order_id = ? ORDER BY attempt DESC LIMIT 1', orderId);
}
const labelById = (db, id) => one(db, 'SELECT * FROM shipping_labels WHERE id = ?', id);
// Bloc « bordereau » du détail d'une commande dans STUDIO.
export async function orderShipping(env, order, settings) {
  const status = boxtalStatus(env, settings);
  const row = await latestLabel(env.db, order.id);
  const active = row && ACTIVE.includes(row.state);
  const payable = ['paid', 'partially_refunded'].includes(order.status);
  const method = order.shipping_method ?? 'home';
  const offer = method === 'relay' ? parseRelayId(order.relay_id)?.offer ?? null : settings.boxtal_offer_home;
  return { boxtal: { ready: status.ready, mode: status.mode, reason: status.reason }, label: labelView(row, { boxtalReady: status.ready }),
    offer: offer ? { code: offer, carrier: carrierName(offer) } : null,
    can_create: status.ready && payable && !active && Boolean(offer) && (method !== 'relay' || Boolean(parseRelayId(order.relay_id))) };
}

function splitName(full) {
  const parts = String(full ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1) return { firstName: parts[0].slice(0, 40), lastName: parts[0].slice(0, 40) };
  return { firstName: parts.slice(0, -1).join(' ').slice(0, 40), lastName: parts.at(-1).slice(0, 40) };
}
const senderAddress = (sender) => ({ type: 'RESIDENTIAL', contact: { firstName: sender.first_name, lastName: sender.last_name, email: sender.email, phone: sender.phone,
  ...(sender.company ? { company: sender.company } : {}) },
location: { street: sender.street, postalCode: sender.postcode, city: sender.city, countryIsoCode: 'FR' }, ...(sender.line2 ? { additionalInformation: sender.line2 } : {}) });
const packageOf = (settings, parcel, valueCents) => ({ type: 'PARCEL', weight: parcel.weight_kg, length: parcel.length_cm, width: parcel.width_cm, height: parcel.height_cm,
  value: { value: Math.round(valueCents) / 100, currency: 'EUR' },
  content: { id: /^content:v1:\d{5}$/.test(settings.boxtal_content ?? '') ? settings.boxtal_content : 'content:v1:40110', description: 'Vêtement' } });
const labelTypeOf = (settings) => (LABEL_FORMATS.includes(settings.boxtal_label_format) ? settings.boxtal_label_format : 'PDF_A4');
// Corps de la commande d'expédition. Point relais : le point (code de l'offre choisie) ; Stripe ne
// demande pas l'adresse du client pour un relais, l'adresse du point sert alors d'adresse du
// destinataire (à confirmer en Sandbox). Aucune donnée n'est gardée après l'appel.
export function shippingOrderBody({ order, label, settings, sender, contact, relay, parcel }) {
  const name = splitName(order.shipping_method === 'relay' ? contact.recipient_name ?? contact.name : contact.shipping_name ?? contact.name);
  if (!name) throw Object.assign(new Error('recipient_name'), { code: 'recipient_address' });
  const phone = normalizePhone(contact.phone);
  if (!phone) throw Object.assign(new Error('recipient_phone'), { code: 'recipient_phone' });
  if (!validEmail(contact.email ?? '')) throw Object.assign(new Error('recipient_email'), { code: 'recipient_email' });
  let location;
  if (label.method === 'relay') {
    const a = relay?.address ?? {};
    location = { street: a.line1, postalCode: a.postcode, city: a.city, countryIsoCode: a.country ?? 'FR' };
  } else {
    const a = contact.address ?? {};
    location = { street: text(a.line1), postalCode: text(a.postal_code, 10), city: text(a.city, 60), countryIsoCode: text(a.country, 2) ?? 'FR' };
  }
  if (!location.street || !/^\d{5}$/.test(location.postalCode ?? '') || !location.city) throw Object.assign(new Error('recipient_address'), { code: 'recipient_address' });
  const line2 = label.method === 'home' ? text(contact.address?.line2) : null;
  return {
    shippingOfferCode: label.offer, labelType: labelTypeOf(settings), insured: false,
    shipment: {
      externalId: label.external_id,
      fromAddress: senderAddress(sender),
      toAddress: { type: 'RESIDENTIAL', contact: { ...name, email: contact.email.trim(), phone }, location, ...(line2 ? { additionalInformation: line2 } : {}) },
      packages: [packageOf(settings, parcel, order.subtotal_cents)],
      ...(label.pickup_point ? { pickupPointCode: label.pickup_point } : {}),
    },
  };
}

const labelSet = (db, id, fields, guard, now) => {
  const keys = Object.keys(fields);
  return sql(db, `UPDATE shipping_labels SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND ${guard}`,
    ...keys.map((k) => fields[k]), now, id);
};
// Ligne de compatibilité (shipments) : « pending » tant qu'un bordereau est en cours ou à vérifier,
// « bought » une fois confirmé, « failed » si aucun n'est actif (refusé, annulé, absent). Sans effet
// pour un bordereau d'essai (aucune commande).
const shipmentBought = (db, orderId, ref, now) => sql(db, `UPDATE shipments SET label_status = 'bought', carrier_ref = ?, updated_at = ?
  WHERE order_id = ? AND EXISTS (SELECT 1 FROM shipping_labels WHERE order_id = ? AND boxtal_id = ? AND state = 'created')`, ref, now, orderId, orderId, ref);
const shipmentFreed = (db, orderId, now) => sql(db, `UPDATE shipments SET label_status = 'failed', updated_at = ?
  WHERE order_id = ? AND NOT EXISTS (SELECT 1 FROM shipping_labels WHERE order_id = ? AND state IN ('requesting', 'uncertain', 'created', 'cancel_requested'))`,
now, orderId, orderId);
const orderOf = (db, label) => (label.order_id ? one(db, 'SELECT * FROM orders WHERE id = ?', label.order_id) : null);
const subject = (order) => (order ? `commande ${orderName(order)}` : 'bordereau d’essai');

const KINDS = { created: 'label_created', rejected: 'label_rejected', uncertain: 'label_uncertain', cancelled: 'label_cancelled',
  ready: 'label_ready', recovered: 'label_recovered', duplicate: 'label_duplicate', auth: 'boxtal_auth' };
async function say(deps, what, label, order, extra = '') {
  const about = subject(order);
  const carrier = carrierName(label.offer);
  const t = {
    created: ['info', `Bordereau Sandbox créé : ${about}`, `${carrier}${label.price_ht_cents !== null && label.price_ht_cents !== undefined ? `, ${(label.price_ht_cents / 100).toFixed(2).replace('.', ',')} € HT` : ''}. Bordereau fictif, aucun achat réel.`],
    rejected: ['warning', `Bordereau refusé par Boxtal : ${about}`, `${extra} Rien n’a été acheté.`],
    uncertain: ['critical', `Bordereau à vérifier : ${about}`, 'Réponse de Boxtal perdue. Rien ne sera racheté automatiquement : vérifie dans Boxtal (Sandbox), puis décide dans STUDIO.'],
    cancelled: ['info', `Bordereau annulé : ${about}`, `${carrier}. Un nouveau bordereau peut être demandé.`],
    ready: ['info', `Bordereau prêt à imprimer : ${about}`, `${carrier} (Sandbox). À ouvrir dans STUDIO.`],
    recovered: ['info', `Bordereau retrouvé : ${about}`, 'Boxtal a confirmé la commande d’expédition dont la réponse avait été perdue. Aucun second achat.'],
    duplicate: ['critical', `Deux bordereaux : ${about}`, 'Boxtal a confirmé un bordereau déclaré absent alors qu’un autre est actif : annule l’un des deux dans Boxtal.'],
    auth: ['critical', 'Clés Boxtal Sandbox refusées', 'Boxtal refuse les clés de l’application API v3. Bordereaux et suivi suspendus jusqu’à leur correction.'],
  }[what];
  const ref = what === 'auth' ? `boxtal:${new Date(deps.now() * 1000).toISOString().slice(0, 10)}` : `${label.id}${what === 'uncertain' ? `:${label.attempt}` : ''}`;
  await deps.notify({ kind: KINDS[what], ref, level: t[0], title: t[1], body: t[2] });
}

// Appel de création et suite commune (commande ou essai) : bordereau réservé AVANT l'appel.
async function submitLabel(env, deps, { label, order, body, actor }) {
  const { db } = env;
  let created;
  try {
    created = await deps.boxtal.createOrder(body);
  } catch (error) {
    return labelCreateFailed(env, deps, { label, order, error, actor });
  }
  const now = deps.now();
  await batch(db, [
    labelSet(db, label.id, { state: 'created', boxtal_id: created.id, boxtal_status: created.status, price_ht_cents: created.price_ht_cents, error_code: null, error_field: null },
      `state IN ('requesting', 'uncertain')`, now),
    ...(label.order_id ? [shipmentBought(db, label.order_id, created.id, now)] : []),
    audit(db, now, actor, 'label_created', order ? orderName(order) : label.external_id, `sandbox ${created.id}`),
  ]);
  await say(deps, 'created', { ...label, price_ht_cents: created.price_ht_cents }, order);
  return { result: 'created', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
}

async function preconditions(env, deps) {
  const settings = await getSettings(env.db);
  const status = boxtalStatus(env, settings);
  if (!status.ready || !deps.boxtal) throw fail('not_configured', { reason: status.reason ?? 'client' });
  const sender = await readSender(env, settings);
  if (!sender) throw fail('shipping_not_ready', { field: 'sender' });
  const parcel = parseParcel(settings.boxtal_parcel);
  if (!parcel) throw fail('shipping_not_ready', { field: 'parcel' });
  return { settings, sender, parcel };
}

// Demande d'un bordereau Sandbox pour une commande (STUDIO, Face ID).
export async function requestLabel(env, deps, { orderId, actor = 'fondateur' }) {
  const { db } = env;
  const order = await one(db, 'SELECT * FROM orders WHERE id = ?', orderId);
  if (!order) throw fail('not_found');
  const { settings, sender, parcel } = await preconditions(env, deps);
  if (!['paid', 'partially_refunded'].includes(order.status)) throw fail('order_not_shippable');
  const method = order.shipping_method ?? 'home';
  const relay = method === 'relay' ? parseRelayId(order.relay_id) : null;
  if (method === 'relay' && !relay) throw fail('shipping_not_ready', { field: 'relay', reason: 'relay_not_boxtal' });
  const offer = relay ? relay.offer : settings.boxtal_offer_home;
  if (!OFFER.test(offer ?? '')) throw fail('shipping_not_ready', { field: 'offer' });
  const now = deps.now();
  const id = uuid();
  const externalId = `SAYLESS-${orderName(order)}-${randomCode(4)}`;
  let claim;
  try {
    claim = await batch(db, [
      sql(db, `INSERT INTO shipping_labels (id, order_id, purpose, attempt, external_id, mode, method, offer, pickup_point, state, requested_at, updated_at)
        SELECT ?, o.id, 'order', (SELECT COALESCE(MAX(attempt), 0) + 1 FROM shipping_labels WHERE order_id = o.id), ?, 'sandbox', ?, ?, ?, 'requesting', ?, ?
        FROM orders o WHERE o.id = ? AND o.status IN ('paid', 'partially_refunded')`, id, externalId, method, offer, relay?.code ?? null, now, now, orderId),
      sql(db, `INSERT INTO shipments (order_id, method, label_status, attempts, updated_at)
        SELECT ?, ?, 'pending', 1, ? WHERE EXISTS (SELECT 1 FROM shipping_labels WHERE id = ?)
        ON CONFLICT (order_id) DO UPDATE SET label_status = 'pending', attempts = shipments.attempts + 1, updated_at = excluded.updated_at`,
      orderId, method, now, id),
      sql(db, `INSERT INTO audit_log (at, actor, action, target, result) SELECT ?, ?, 'label_requested', ?, ? WHERE EXISTS (SELECT 1 FROM shipping_labels WHERE id = ?)`,
        now, actor, orderName(order), `sandbox ${offer}`, id),
    ]);
  } catch (error) {
    if (error.dbCode === 'unique_failed') {
      const current = await latestLabel(db, orderId);
      return { result: current?.state === 'created' ? 'already_created' : 'in_progress', label: labelView(current, { boxtalReady: true }) };
    }
    throw error;
  }
  if (!claim[0].meta.changes) throw fail('order_not_shippable');
  const label = await labelById(db, id);
  // Coordonnées : déchiffrées en mémoire pour ce seul appel.
  let body;
  try {
    const sealed = (await one(db, 'SELECT sealed FROM order_contacts WHERE order_id = ?', orderId))?.sealed;
    if (!sealed) throw Object.assign(new Error('contact_missing'), { code: 'contact_missing' });
    const contact = await openContact(env, sealed, orderId);
    const snapshot = order.relay_snapshot ? JSON.parse(order.relay_snapshot) : null;
    body = shippingOrderBody({ order, label, settings, sender, contact, relay: snapshot, parcel });
  } catch (error) {
    // Rien n'a été envoyé à Boxtal : échec sûr, un nouveau bordereau peut être demandé après correction.
    const code = typeof error?.code === 'string' && ERROR_TEXTS[error.code] ? error.code : 'contact_missing';
    await batch(db, [labelSet(db, id, { state: 'failed', error_code: code, error_field: null }, `state = 'requesting'`, now), shipmentFreed(db, orderId, now),
      audit(db, now, actor, 'label_failed', orderName(order), code)]);
    return { result: 'failed', label: labelView(await labelById(db, id), { boxtalReady: true }) };
  }
  return submitLabel(env, deps, { label, order, body, actor });
}

// Bordereau d'essai du Sandbox (écran Expéditions, Face ID) : sans commande, de l'expéditeur vers
// lui-même, à domicile ou au premier point relais de l'offre près de son code postal. Un seul actif à
// la fois ; aucune commande, aucun e-mail client, aucune étape de commande.
export async function requestTestLabel(env, deps, { method, actor = 'fondateur' }) {
  const { db } = env;
  if (!['home', 'relay'].includes(method)) throw fail('invalid_request', { field: 'method' });
  const { settings, sender, parcel } = await preconditions(env, deps);
  const offer = method === 'relay' ? settings.boxtal_offer_relay : settings.boxtal_offer_home;
  if (!OFFER.test(offer ?? '')) throw fail('shipping_not_ready', { field: 'offer' });
  let point = null;
  if (method === 'relay') {
    try {
      point = (await deps.boxtal.parcelPoints({ offer, postcode: sender.postcode })).map((e) => pointFromBoxtal(offer, e)).find((p) => p && p.open && p.line1 && p.city) ?? null;
    } catch {
      throw fail('relay_unavailable');
    }
    if (!point) throw fail('relay_unavailable');
  }
  const now = deps.now();
  const id = uuid();
  const externalId = `SAYLESS-ESSAI-${randomCode(4)}`;
  try {
    await batch(db, [
      sql(db, `INSERT INTO shipping_labels (id, order_id, purpose, attempt, external_id, mode, method, offer, pickup_point, state, requested_at, updated_at)
        VALUES (?, NULL, 'test', (SELECT COUNT(*) + 1 FROM shipping_labels WHERE purpose = 'test'), ?, 'sandbox', ?, ?, ?, 'requesting', ?, ?)`,
      id, externalId, method, offer, point ? parseRelayId(point.id).code : null, now, now),
      audit(db, now, actor, 'label_requested', externalId, `sandbox essai ${offer}`),
    ]);
  } catch (error) {
    if (error.dbCode === 'unique_failed') throw fail('label_test_active');
    throw error;
  }
  const label = await labelById(db, id);
  const to = point
    ? { type: 'RESIDENTIAL', contact: senderAddress(sender).contact, location: { street: point.line1, postalCode: point.postcode, city: point.city, countryIsoCode: 'FR' } }
    : senderAddress(sender);
  const body = { shippingOfferCode: offer, labelType: labelTypeOf(settings), insured: false,
    shipment: { externalId, fromAddress: senderAddress(sender), toAddress: to, packages: [packageOf(settings, parcel, 7500)],
      ...(label.pickup_point ? { pickupPointCode: label.pickup_point } : {}) } };
  return submitLabel(env, deps, { label, order: null, body, actor });
}

async function labelCreateFailed(env, deps, { label, order, error, actor }) {
  const { db } = env;
  const now = deps.now();
  const kind = error instanceof BoxtalError ? error.kind : 'uncertain';
  const target = order ? orderName(order) : label.external_id;
  if (kind === 'uncertain' || kind === 'transient') {
    // Issue inconnue : jamais de nouvel achat automatique.
    const code = error?.code && ERROR_TEXTS[error.code] ? error.code : error?.status ? `http_${error.status}` : 'network';
    await batch(db, [labelSet(db, label.id, { state: 'uncertain', error_code: ERROR_TEXTS[code] ? code : 'interrupted', error_field: null }, `state = 'requesting'`, now),
      audit(db, now, actor, 'label_uncertain', target, code)]);
    await say(deps, 'uncertain', label, order);
    return { result: 'uncertain', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
  }
  // Refus net (auth, quota, données) ou requête jamais partie : Boxtal n'a rien créé.
  const code = kind === 'auth' ? 'auth' : kind === 'rate_limited' ? 'rate_limited' : kind === 'not_sent' ? 'not_sent' : error.code ?? `http_${error.status ?? 400}`;
  await batch(db, [labelSet(db, label.id, { state: kind === 'rejected' ? 'rejected' : 'failed', error_code: code, error_field: error.field ?? null }, `state = 'requesting'`, now),
    ...(label.order_id ? [shipmentFreed(db, label.order_id, now)] : []), audit(db, now, actor, 'label_refused', target, code)]);
  if (kind === 'auth') await say(deps, 'auth', label, order);
  else if (kind === 'rejected') await say(deps, 'rejected', label, order, labelErrorText(code, error.field ?? null));
  return { result: kind === 'rejected' ? 'rejected' : 'failed', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
}

// Bordereau « en cours » depuis plus de 2 minutes (Worker arrêté pendant l'appel) : à vérifier.
export async function sweepLabels(env, deps) {
  const { db } = env;
  const now = deps.now();
  const rows = (await sql(db, `UPDATE shipping_labels SET state = 'uncertain', error_code = 'interrupted', updated_at = ?
    WHERE state = 'requesting' AND requested_at <= ? RETURNING id, order_id, attempt, offer`, now, now - REQUEST_STALE).all()).results ?? [];
  for (const row of rows) {
    if (!fits(deps, COST.labelAlert)) break;
    await say(deps, 'uncertain', row, await orderOf(db, row));
  }
  return rows.length;
}

// Bordereau d'une commande, ou bordereau d'essai désigné par son identifiant.
export async function labelFor(db, { orderId = null, labelId = null, state = null }) {
  const row = orderId ? await latestLabel(db, orderId) : await one(db, `SELECT * FROM shipping_labels WHERE id = ? AND purpose = 'test'`, labelId);
  return row && (!state || row.state === state) ? row : null;
}

// Décision du fondateur sur un bordereau « à vérifier » (Face ID), après contrôle dans Boxtal :
// « exists » avec la référence Boxtal (vérifiée par une lecture chez Boxtal), ou « absent ».
export async function decideLabel(env, deps, { orderId = null, labelId = null, decision, boxtalRef = null, actor = 'fondateur' }) {
  const { db } = env;
  const label = await labelFor(db, { orderId, labelId, state: 'uncertain' });
  if (!label) throw fail('label_not_uncertain');
  const order = await orderOf(db, label);
  const target = order ? orderName(order) : label.external_id;
  const now = deps.now();
  if (decision === 'absent') {
    await batch(db, [labelSet(db, label.id, { state: 'failed', error_code: 'founder_absent', decided_at: now }, `state = 'uncertain'`, now),
      ...(label.order_id ? [shipmentFreed(db, label.order_id, now)] : []), audit(db, now, actor, 'label_decided', target, 'absent')]);
    return labelView(await labelById(db, label.id), { boxtalReady: true });
  }
  if (decision !== 'exists' || typeof boxtalRef !== 'string' || !/^[A-Za-z0-9_-]{4,60}$/.test(boxtalRef.trim())) throw fail('invalid_request', { field: 'boxtal_ref' });
  if (!deps.boxtal) throw fail('not_configured');
  let found;
  try {
    found = await deps.boxtal.getOrder(boxtalRef.trim());
  } catch (error) {
    if (error instanceof BoxtalError && ['not_found', 'rejected'].includes(error.kind)) throw fail('boxtal_ref_unknown');
    throw fail('service_unavailable');
  }
  if (found.status === 'CANCELLED') throw fail('boxtal_ref_unknown');
  try {
    await batch(db, [labelSet(db, label.id, { state: 'created', boxtal_id: found.id, boxtal_status: found.status, price_ht_cents: found.price_ht_cents,
      error_code: null, decided_at: now }, `state = 'uncertain'`, now), ...(label.order_id ? [shipmentBought(db, label.order_id, found.id, now)] : []),
    audit(db, now, actor, 'label_decided', target, `exists ${found.id}`)]);
  } catch (error) {
    if (error.dbCode === 'unique_failed') throw fail('invalid_request', { field: 'boxtal_ref' });
    throw error;
  }
  return labelView(await labelById(db, label.id), { boxtalReady: true });
}

// Annulation avant dépôt (Face ID). Issue inconnue : reste « annulation demandée », relue chez Boxtal.
export async function cancelLabel(env, deps, { orderId = null, labelId = null, actor = 'fondateur' }) {
  const { db } = env;
  if (!deps.boxtal) throw fail('not_configured');
  const label = await labelFor(db, { orderId, labelId, state: 'created' });
  const view = labelView(label, { boxtalReady: true });
  if (!view?.actions.cancel) throw fail('label_not_cancellable');
  const order = await orderOf(db, label);
  const target = order ? orderName(order) : label.external_id;
  const now = deps.now();
  const claim = await batch(db, [labelSet(db, label.id, { state: 'cancel_requested' }, `state = 'created'`, now)]);
  if (!claim[0].meta.changes) throw fail('label_not_cancellable');
  try {
    await deps.boxtal.cancelOrder(label.boxtal_id);
  } catch (error) {
    if (error instanceof BoxtalError && ['rejected', 'not_found', 'auth', 'rate_limited', 'not_sent'].includes(error.kind)) {
      await batch(db, [labelSet(db, label.id, { state: 'created', error_code: error.kind === 'rejected' ? 'cancel_refused' : error.kind }, `state = 'cancel_requested'`, now),
        audit(db, now, actor, 'label_cancel', target, `refuse ${error.code ?? error.kind}`)]);
      return { result: 'refused', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
    }
    await batch(db, [audit(db, now, actor, 'label_cancel', target, 'incertaine')]);
    return { result: 'uncertain', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
  }
  await finishCancel(env, deps, label, order, actor);
  return { result: 'cancelled', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
}
async function finishCancel(env, deps, label, order, actor) {
  const { db } = env;
  const now = deps.now();
  const done = await batch(db, [labelSet(db, label.id, { state: 'cancelled', boxtal_status: 'CANCELLED', error_code: null }, `state = 'cancel_requested'`, now),
    ...(label.order_id ? [shipmentFreed(db, label.order_id, now)] : []), audit(db, now, actor, 'label_cancelled', order ? orderName(order) : label.external_id, label.boxtal_id)]);
  if (done[0].meta.changes) await say(deps, 'cancelled', label, order);
}

// Lien du bordereau (PDF signé par Boxtal, à durée limitée) : demandé à chaque ouverture, jamais
// stocké ; il contient l'adresse du client, d'où Face ID et l'entrée au journal.
export async function labelDocument(env, deps, { orderId = null, labelId = null, actor = 'fondateur' }) {
  const { db } = env;
  if (!deps.boxtal) throw fail('not_configured');
  const label = await labelFor(db, { orderId, labelId, state: 'created' });
  if (!label) throw fail('label_not_ready');
  let docs;
  try {
    docs = await deps.boxtal.documents(label.boxtal_id);
  } catch {
    throw fail('service_unavailable');
  }
  const doc = docs.find((d) => d?.type === 'LABEL' && typeof d.url === 'string' && /^https:\/\/[a-z0-9.-]+\.boxtal\.(build|com)\//.test(d.url));
  const now = deps.now();
  if (!doc) return { ready: false };
  await batch(db, [labelSet(db, label.id, { documents_at: label.documents_at ?? now }, '1', now),
    audit(db, now, actor, 'label_document', label.external_id, 'ok')]);
  return { ready: true, url: doc.url, format: typeof doc.format === 'string' ? doc.format.slice(0, 20) : null };
}

// ---------- suivi ----------
const TRACKING_MAP = { SHIPPED: 'in_transit', IN_TRANSIT: 'in_transit', OUT_FOR_DELIVERY: 'in_transit', FAILED_ATTEMPT: 'in_transit',
  REACHED_DELIVERY_PICKUP_POINT: 'available_at_relay', DELIVERED: 'delivered', RETURNED: 'returned' };
const INCIDENTS = new Set(['FAILED_ATTEMPT', 'EXCEPTION']);
const CARRIER_HOSTS = /(^|\.)(laposte\.fr|colissimo\.fr|chronopost\.fr|mondialrelay\.(com|fr)|colisprive\.(com|fr)|relaiscolis\.com|ups\.com|dhl\.(com|fr)|boxtal\.(com|build))$/i;
function trackingUrl(value) {
  if (typeof value !== 'string' || value.length > 400) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && CARRIER_HOSTS.test(url.hostname) ? url.toString() : null;
  } catch {
    return null;
  }
}
// Suivi d'un colis (webhook TRACKING_CHANGED ou relève) : statut, numéro et lien du transporteur ;
// pour une commande, étapes (expédiée, remise, retournée) une seule fois, e-mail d'expédition au
// client (intention durable dans le même lot), alertes Discord et iPhone par trackingUpdate.
// Bordereau d'essai : seul le bordereau est mis à jour (aucune commande, aucun e-mail).
export async function applyTracking(env, deps, label, trackings) {
  const { db } = env;
  const t = (Array.isArray(trackings) ? trackings : []).find((x) => typeof x?.status === 'string') ?? null;
  if (!t || !(t.status in TRACKING_TEXTS)) return null;
  const order = label.order_id ? await one(db, 'SELECT id, number, reference, source, status, shipping_method FROM orders WHERE id = ?', label.order_id) : null;
  if (label.order_id && !order) return null;
  const now = deps.now();
  const number = typeof t.trackingNumber === 'string' && /^[A-Za-z0-9-]{4,40}$/.test(t.trackingNumber) ? t.trackingNumber : null;
  const url = trackingUrl(t.packageTrackingUrl);
  const mapped = TRACKING_MAP[t.status] ?? null;
  const carrier = carrierName(label.offer);
  const statements = [labelSet(db, label.id, { tracking_status: t.status, tracking_number: number ?? label.tracking_number, tracking_url: url ?? label.tracking_url,
    tracking_at: now, final: t.isFinal === true || ['DELIVERED', 'RETURNED'].includes(t.status) ? 1 : 0, checked_at: now }, '1', now)];
  if (order) {
    const shippable = `(SELECT status FROM orders WHERE id = ?) IN ('paid', 'partially_refunded')`;
    const once = (kind) => `NOT EXISTS (SELECT 1 FROM order_events WHERE order_id = ? AND kind = '${kind}')`;
    if (mapped) {
      statements.push(sql(db, `INSERT INTO order_events (order_id, kind, detail, actor, at) SELECT ?, 'shipped', ?, 'boxtal', ? WHERE ${shippable} AND ${once('shipped')}`,
        order.id, JSON.stringify({ carrier, tracking: number, url, source: 'boxtal' }), now, order.id, order.id));
      // E-mail « en route » : seulement tant que le colis n'est ni livré ni retourné.
      if (['in_transit', 'available_at_relay'].includes(mapped) && order.source === 'storefront' && env.PUBLIC_ORIGIN && emailReady(env)) {
        statements.push(intentStatement(db, { kind: 'order_shipped', dedupe: `shipped:${order.id}`, ref: order.id, now,
          when: `EXISTS (SELECT 1 FROM order_events WHERE order_id = ? AND kind = 'shipped')`, params: [order.id] }));
      }
    }
    if (mapped === 'delivered') {
      statements.push(sql(db, `INSERT INTO order_events (order_id, kind, detail, actor, at) SELECT ?, 'delivered', ?, 'boxtal', ? WHERE ${shippable} AND ${once('delivered')}`,
        order.id, JSON.stringify({ source: 'boxtal' }), now, order.id, order.id));
    }
    if (mapped === 'returned') {
      statements.push(sql(db, `INSERT INTO order_events (order_id, kind, detail, actor, at) SELECT ?, 'returned', ?, 'boxtal', ? WHERE ${once('returned')}`,
        order.id, JSON.stringify({ source: 'boxtal' }), now, order.id));
    }
  }
  await batch(db, statements);
  if (order && mapped) await trackingUpdate(env, order.id, mapped, deps);
  if (INCIDENTS.has(t.status)) {
    await deps.notify({ kind: 'parcel_incident', ref: `${label.id}:${t.status}:${String(t.trackingDateTime ?? now).slice(0, 19)}`, level: 'warning',
      title: `${order ? `Colis ${orderName(order)}` : 'Colis d’essai'} : ${TRACKING_TEXTS[t.status].toLowerCase()}`, body: `${carrier}. Détail dans Boxtal ; aucune donnée de client ici.` });
  }
  return t.status;
}

// Relève de secours (tâche planifiée, puis bouton « Actualiser ») : bordereaux confirmés dont le
// suivi n'est pas terminé, et annulations dont l'issue est inconnue. Lectures seules chez Boxtal.
export async function refreshLabel(env, deps, label) {
  const { db } = env;
  const now = deps.now();
  const order = await orderOf(db, label);
  if (label.state === 'cancel_requested') {
    const found = await deps.boxtal.getOrder(label.boxtal_id);
    if (found.status === 'CANCELLED') return finishCancel(env, deps, label, order, 'boxtal');
    await batch(db, [labelSet(db, label.id, { state: 'created', checked_at: now }, `state = 'cancel_requested'`, now)]);
    return null;
  }
  if (!label.documents_at) {
    const docs = await deps.boxtal.documents(label.boxtal_id);
    if (docs.some((d) => d?.type === 'LABEL')) {
      const done = await batch(db, [labelSet(db, label.id, { documents_at: now }, 'documents_at IS NULL', now)]);
      if (done[0].meta.changes) await say(deps, 'ready', label, order);
    }
  }
  const trackings = await deps.boxtal.tracking(label.boxtal_id);
  const status = trackings.length ? await applyTracking(env, deps, label, trackings) : null;
  if (!status) await batch(db, [labelSet(db, label.id, { checked_at: now }, '1', now)]);
  return status;
}
export async function pollShipments(env, deps, { limit = 3 } = {}) {
  const { db } = env;
  if (!deps.boxtal) return 0;
  const settings = await getSettings(db);
  if (!boxtalStatus(env, settings).ready) return 0;
  const now = deps.now();
  const rows = await all(db, `SELECT * FROM shipping_labels WHERE state IN ('created', 'cancel_requested') AND final = 0
    AND (checked_at IS NULL OR checked_at <= ?) ORDER BY COALESCE(checked_at, 0), requested_at LIMIT ?`, now - POLL_EVERY, limit);
  let done = 0;
  for (const row of rows) {
    if (!fits(deps, COST.boxtalPoll)) break;
    try {
      await refreshLabel(env, deps, row);
    } catch (error) {
      await batch(db, [labelSet(db, row.id, { checked_at: now }, '1', now)]);
      if (error instanceof BoxtalError && error.kind === 'auth') {
        await say(deps, 'auth', row, null);
        break;
      }
    }
    done += 1;
  }
  return done;
}

// ---------- webhooks Boxtal ----------
const EVENT_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const EXTERNAL = /^SAYLESS-[A-Za-z0-9-]{1,40}$/;
// Autre bordereau actif pour la même commande (ou autre essai actif) : jamais deux à la fois.
const otherActive = (db, label) => (label.order_id
  ? one(db, `SELECT id FROM shipping_labels WHERE order_id = ? AND id <> ? AND state IN ('requesting', 'uncertain', 'created', 'cancel_requested')`, label.order_id, label.id)
  : one(db, `SELECT id FROM shipping_labels WHERE purpose = 'test' AND id <> ? AND final = 0 AND state IN ('requesting', 'uncertain', 'created', 'cancel_requested')`, label.id));
// Événement à signature vérifiée (routes.mjs). Effets idempotents (gardes d'état, étapes uniques,
// clés de notification), puis événement noté : un renvoi de Boxtal ne refait rien.
export async function applyBoxtalEvent(env, deps, event, digest) {
  const { db } = env;
  const now = deps.now();
  const type = event?.type;
  if (!['DOCUMENT_CREATED', 'TRACKING_CHANGED'].includes(type)) return { ignored: true };
  const eventId = typeof event.id === 'string' && EVENT_ID.test(event.id) ? event.id : `sha256:${digest}`;
  if (await one(db, 'SELECT 1 AS x FROM boxtal_events WHERE id = ?', eventId)) return { duplicate: true };
  const external = typeof event.shipmentExternalId === 'string' && EXTERNAL.test(event.shipmentExternalId) ? event.shipmentExternalId : null;
  const ref = typeof event.shippingOrderId === 'string' && /^[A-Za-z0-9_-]{4,60}$/.test(event.shippingOrderId) ? event.shippingOrderId : null;
  let label = external ? await one(db, 'SELECT * FROM shipping_labels WHERE external_id = ?', external) : null;
  if (!label && ref) label = await one(db, 'SELECT * FROM shipping_labels WHERE boxtal_id = ?', ref);
  let result = 'unknown_order';
  if (label) {
    const order = await orderOf(db, label);
    const target = order ? orderName(order) : label.external_id;
    result = 'applied';
    // Réponse perdue à la création : la commande d'expédition existe bien chez Boxtal.
    if (ref && !label.boxtal_id) {
      if (['requesting', 'uncertain'].includes(label.state)) {
        // « requesting » : la réponse de création est seulement en retard ; elle confirmera elle-même.
        await batch(db, [labelSet(db, label.id, { state: 'created', boxtal_id: ref, error_code: null }, `state IN ('requesting', 'uncertain')`, now),
          ...(label.order_id ? [shipmentBought(db, label.order_id, ref, now)] : []), audit(db, now, 'boxtal', 'label_recovered', target, ref)]);
        if (label.state === 'uncertain') await say(deps, 'recovered', label, order);
        result = 'recovered';
      } else if (['failed', 'rejected'].includes(label.state)) {
        if (await otherActive(db, label)) {
          await batch(db, [labelSet(db, label.id, { boxtal_id: ref, error_code: 'exists_after_all' }, 'boxtal_id IS NULL', now),
            audit(db, now, 'boxtal', 'label_duplicate', target, ref)]);
          await say(deps, 'duplicate', label, order);
          result = 'duplicate';
        } else {
          await batch(db, [labelSet(db, label.id, { state: 'created', boxtal_id: ref, error_code: null }, `state IN ('failed', 'rejected')`, now),
            ...(label.order_id ? [shipmentBought(db, label.order_id, ref, now)] : []), audit(db, now, 'boxtal', 'label_recovered', target, ref)]);
          await say(deps, 'recovered', label, order);
          result = 'recovered';
        }
      }
      label = await labelById(db, label.id);
    }
    if (type === 'DOCUMENT_CREATED') {
      const docs = Array.isArray(event.payload?.documents) ? event.payload.documents : [];
      if (docs.some((d) => d?.type === 'LABEL')) {
        const done = await batch(db, [labelSet(db, label.id, { documents_at: now }, 'documents_at IS NULL', now)]);
        if (done[0].meta.changes && label.state === 'created') await say(deps, 'ready', label, order);
      }
    } else if (['created', 'cancel_requested'].includes(label.state)) {
      await applyTracking(env, deps, label, event.payload?.trackings);
    }
  }
  await batch(db, [sql(db, `INSERT INTO boxtal_events (id, type, label_id, received_at, result) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    eventId, type, label?.id ?? null, now, result), sql(db, `UPDATE settings SET value = ? WHERE key = 'boxtal_last_webhook_at'`, String(now))]);
  return { result };
}

// ---------- abonnements, contrôle, tarifs ----------
export const EVENT_TYPES = ['DOCUMENT_CREATED', 'TRACKING_CHANGED'];
// Abonnements aux webhooks (STUDIO, Face ID) : lus d'abord, puis seulement ceux qui manquent sont
// créés (un nouvel essai ne crée pas de doublon). Secret du webhook : celui du Worker, jamais affiché.
export async function ensureSubscriptions(env, deps, { callbackUrl, actor = 'fondateur' }) {
  if (!deps.boxtal) throw fail('not_configured');
  if (typeof env.BOXTAL_WEBHOOK_SECRET !== 'string' || env.BOXTAL_WEBHOOK_SECRET.length < 32) throw fail('shipping_not_ready', { field: 'webhook_secret' });
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?\/webhooks\/boxtal$/.test(callbackUrl)) throw fail('invalid_request', { field: 'callback' });
  let existing;
  try {
    existing = await deps.boxtal.subscriptions();
  } catch (error) {
    throw fail(error instanceof BoxtalError && error.kind === 'auth' ? 'boxtal_auth' : 'service_unavailable');
  }
  const ours = existing.filter((s) => s?.callbackUrl === callbackUrl && s?.status !== 'INACTIVE');
  const created = [];
  for (const eventType of EVENT_TYPES) {
    if (ours.some((s) => s.eventType === eventType)) continue;
    try {
      created.push(await deps.boxtal.subscribe({ eventType, callbackUrl, webhookSecret: env.BOXTAL_WEBHOOK_SECRET }));
    } catch (error) {
      if (error instanceof BoxtalError && error.kind === 'uncertain') throw fail('service_unavailable', { reason: 'subscription_uncertain' });
      throw fail(error instanceof BoxtalError && error.kind === 'auth' ? 'boxtal_auth' : 'service_unavailable');
    }
  }
  const active = [...ours.map((s) => ({ id: s.id ?? null, eventType: s.eventType })), ...created];
  const now = deps.now();
  await batch(env.db, [sql(env.db, `UPDATE settings SET value = ? WHERE key = 'boxtal_subscriptions'`, JSON.stringify({ callbackUrl, events: active.map((s) => s.eventType), at: now })),
    audit(env.db, now, actor, 'boxtal_subscriptions', callbackUrl.replace(/^https:\/\//, ''), `${created.length} créé(s)`)]);
  return { created: created.length, events: active.map((s) => s.eventType) };
}

// Devis Sandbox (API v1, la v3 n'en propose pas) : coût de chaque offre pour le colis réglé, du code
// postal de l'expéditeur à une destination, comparé au tarif payé par le client (4,90 € / 8,50 €).
// Marge = prix client TTC − coût TTC (sans SIRET ni franchise récupérable, la TVA n'est pas déduite).
export async function simulateRates(env, deps, { postcode, city }) {
  if (!deps.boxtal) throw fail('not_configured');
  const settings = await getSettings(env.db);
  if (!boxtalStatus(env, settings).ready) throw fail('not_configured');
  const destination = text(city, 60);
  if (!/^\d{5}$/.test(postcode ?? '') || !destination) throw fail('invalid_request', { field: 'destination' });
  const sender = await readSender(env, settings);
  if (!sender) throw fail('shipping_not_ready', { field: 'sender' });
  const parcel = parseParcel(settings.boxtal_parcel);
  if (!parcel) throw fail('shipping_not_ready', { field: 'parcel' });
  const content = /^content:v1:(\d{5})$/.exec(settings.boxtal_content ?? '')?.[1] ?? '40110';
  let offers;
  try {
    offers = await deps.boxtal.quote({ 'colis_1.poids': String(parcel.weight_kg), 'colis_1.longueur': String(parcel.length_cm),
      'colis_1.largeur': String(parcel.width_cm), 'colis_1.hauteur': String(parcel.height_cm), code_contenu: content,
      'expediteur.pays': 'FR', 'expediteur.code_postal': sender.postcode, 'expediteur.ville': sender.city, 'expediteur.type': 'particulier',
      'destinataire.pays': 'FR', 'destinataire.code_postal': postcode, 'destinataire.ville': destination, 'destinataire.type': 'particulier' });
  } catch (error) {
    throw fail(error instanceof BoxtalError && error.kind === 'auth' ? 'boxtal_auth' : error instanceof BoxtalError && error.kind === 'rejected' ? 'invalid_request' : 'service_unavailable',
      error instanceof BoxtalError && error.code ? { reason: error.code } : {});
  }
  const rates = Object.fromEntries((await all(env.db, 'SELECT method, cents FROM shipping_rates')).map((r) => [r.method, r.cents]));
  const price = (o) => (o.delivery === 'PICKUP_POINT' ? rates.relay : o.delivery === 'HOME' ? rates.home : null) ?? null;
  const view = (o) => (o ? { ...o, customer_cents: price(o), margin_cents: price(o) === null ? null : price(o) - o.ttc_cents } : null);
  const sorted = [...offers].sort((a, b) => a.ttc_cents - b.ttc_cents);
  return { parcel, from: { postcode: sender.postcode, city: sender.city }, to: { postcode, city: destination },
    relay: view(offers.find((o) => o.code === settings.boxtal_offer_relay) ?? null), home: view(offers.find((o) => o.code === settings.boxtal_offer_home) ?? null),
    cheapest: { relay: sorted.filter((o) => o.delivery === 'PICKUP_POINT').slice(0, 3).map(view), home: sorted.filter((o) => o.delivery === 'HOME').slice(0, 3).map(view) },
    count: offers.length, offer_codes: { relay: settings.boxtal_offer_relay, home: settings.boxtal_offer_home } };
}

// ---------- écran Expéditions de STUDIO ----------
export async function shippingOverview(env, deps, { callbackUrl }) {
  const { db } = env;
  const settings = await getSettings(db);
  const status = boxtalStatus(env, settings);
  const sender = await readSender(env, settings);
  const subscriptions = (() => { try { return JSON.parse(settings.boxtal_subscriptions || 'null'); } catch { return null; } })();
  const uncertain = await all(db, `SELECT l.*, o.number, o.reference FROM shipping_labels l LEFT JOIN orders o ON o.id = l.order_id
    WHERE l.state IN ('uncertain', 'cancel_requested') ORDER BY l.requested_at LIMIT 20`);
  const tests = await all(db, `SELECT * FROM shipping_labels WHERE purpose = 'test' ORDER BY requested_at DESC, attempt DESC LIMIT 5`);
  const counts = Object.fromEntries((await all(db, 'SELECT state, COUNT(*) AS n FROM shipping_labels GROUP BY state')).map((r) => [r.state, r.n]));
  const lastWebhook = Number(settings.boxtal_last_webhook_at || 0);
  const relayOk = Number(settings.relay_last_ok_at || 0);
  return { status: { ready: status.ready, mode: status.mode, reason: status.reason, keys: Boolean(status.keys), webhook_secret: typeof env.BOXTAL_WEBHOOK_SECRET === 'string' && env.BOXTAL_WEBHOOK_SECRET.length >= 32,
    environment: env.ENVIRONMENT ?? 'local' },
  settings: { mode: settings.boxtal_mode, offer_relay: settings.boxtal_offer_relay, offer_home: settings.boxtal_offer_home,
    carrier_relay: carrierName(settings.boxtal_offer_relay), carrier_home: carrierName(settings.boxtal_offer_home),
    parcel: parseParcel(settings.boxtal_parcel), label_format: settings.boxtal_label_format, sender },
  subscriptions: subscriptions && subscriptions.callbackUrl === callbackUrl ? { events: subscriptions.events ?? [], at: subscriptions.at ? iso(subscriptions.at) : null }
    : { events: [], at: null }, callback_url: callbackUrl,
  last_webhook_at: lastWebhook ? iso(lastWebhook) : null,
  relays: { last_ok_at: relayOk ? iso(relayOk) : null, last_error: settings.relay_last_error ? settings.relay_last_error.split(':')[0] : null },
  counts, attention: uncertain.map((l) => ({ order_id: l.order_id, order: l.order_id ? (l.number ? pad4(l.number) : l.reference) : null, ...labelView(l, { boxtalReady: status.ready }) })),
  tests: tests.map((l) => labelView(l, { boxtalReady: status.ready })) };
}

export async function saveShippingSettings(env, deps, body, actor = 'fondateur') {
  const { db } = env;
  const statements = [];
  const changed = [];
  if (body.mode !== undefined) {
    if (!['sandbox', 'off'].includes(body.mode)) throw fail('invalid_request', { field: 'mode' });
    if (body.mode === 'sandbox') {
      const status = boxtalStatus(env, { boxtal_mode: 'sandbox' });
      if (!status.ready) throw fail('not_configured', { reason: status.reason });
    }
    statements.push(sql(db, `UPDATE settings SET value = ? WHERE key = 'boxtal_mode'`, body.mode));
    changed.push('mode');
  }
  for (const [field, key] of [['offer_relay', 'boxtal_offer_relay'], ['offer_home', 'boxtal_offer_home']]) {
    if (body[field] === undefined) continue;
    if (!OFFER.test(body[field])) throw fail('invalid_request', { field });
    statements.push(sql(db, 'UPDATE settings SET value = ? WHERE key = ?', body[field], key));
    changed.push(field);
  }
  if (body.parcel !== undefined) {
    const parcel = parseParcel(body.parcel);
    if (!parcel) throw fail('invalid_request', { field: 'parcel' });
    statements.push(sql(db, `UPDATE settings SET value = ? WHERE key = 'boxtal_parcel'`, JSON.stringify(parcel)));
    changed.push('parcel');
  }
  if (body.label_format !== undefined) {
    if (!LABEL_FORMATS.includes(body.label_format)) throw fail('invalid_request', { field: 'label_format' });
    statements.push(sql(db, `UPDATE settings SET value = ? WHERE key = 'boxtal_label_format'`, body.label_format));
    changed.push('label_format');
  }
  if (body.sender !== undefined) {
    const sealed = await sealPayload(env, senderFrom(body.sender), 'sender:boxtal');
    if (!sealed) throw fail('not_configured', { reason: 'pii_key' });
    statements.push(sql(db, `UPDATE settings SET value = ? WHERE key = 'boxtal_sender'`, sealed));
    changed.push('sender');
  }
  if (!statements.length) throw fail('invalid_request');
  statements.push(audit(db, deps.now(), actor, 'shipping_settings', changed.join(','), 'ok'));
  await batch(db, statements);
  return changed;
}

export async function checkBoxtal(env, deps) {
  if (!deps.boxtal) throw fail('not_configured', { reason: 'keys_missing' });
  try {
    return { ok: true, categories: await deps.boxtal.check() };
  } catch (error) {
    return { ok: false, code: error instanceof BoxtalError ? `${error.kind}${error.status ? `_${error.status}` : ''}` : 'erreur' };
  }
}

// Ligne « Expéditions » de l'écran Santé.
export async function shippingHealth(env, settings) {
  const status = boxtalStatus(env, settings);
  if (!status.ready) {
    const why = { production_refused: 'Refusé en production (Sandbox uniquement dans cette version)', off: status.keys ? 'Clés Sandbox saisies ; Boxtal coupé dans Expéditions' : 'Boxtal non activé (Sandbox à configurer)',
      keys_missing: 'Clés Boxtal Sandbox à saisir' }[status.reason] ?? 'Non configuré';
    return { name: 'Expéditions Boxtal', state: status.reason === 'production_refused' ? 'alert' : 'todo', detail: why };
  }
  const attention = (await one(env.db, `SELECT COUNT(*) AS n FROM shipping_labels WHERE state IN ('uncertain', 'cancel_requested')`)).n;
  const relayError = settings.relay_last_error ? settings.relay_last_error.split(':')[0] : null;
  const parts = ['Sandbox actif (bordereaux fictifs)'];
  if (attention) parts.push(`${attention} bordereau(x) à vérifier`);
  if (relayError) parts.push(`dernière recherche de points relais en échec (${relayError})`);
  if (!env.BOXTAL_WEBHOOK_SECRET) parts.push('secret du webhook à saisir (suivi par relève seulement)');
  return { name: 'Expéditions Boxtal', state: attention || relayError ? 'alert' : 'ok', detail: parts.join(' ; ') };
}
export const _test = { openingDays, splitName, trackingUrl, senderFrom, SETTING_KEYS };
