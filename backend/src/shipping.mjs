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
// - Chaque transition d'un bordereau est écrite avec ses suites (journal, étapes de commande, e-mail,
//   notifications) dans UN lot D1 : tout ou rien (transition() ci-dessous). Le suivi n'avance que
//   vers un état plus récent ; un état final ne change plus (applyTracking).
// - « Coupé » : aucun appel vers Boxtal, sauf « Vérifier la connexion » (lecture seule) ; les webhooks
//   des colis déjà créés restent appliqués. Hors des environnements autorisés, rien (boxtal.mjs).
import { all, audit, batch, fail, getSettings, iso, one, pad4, randomCode, sql, uuid } from './lib.mjs';
import { BoxtalError, OFFER, POINT_CODE, appFingerprint, boxtalStatus, carrierName, sandboxAllowed, secretFingerprint } from './boxtal.mjs';
import { openContact, openPayload, sealPayload } from './security.mjs';
import { emailReady, validEmail } from './email.mjs';
import { intentStatement } from './intents.mjs';
import { shipmentTrackingStatement, trackingNoticeFor, trackingUpdate } from './operations.mjs';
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
  restored_backup: 'Base restaurée depuis une sauvegarde : un bordereau a peut-être été acheté après la copie. Cherche le numéro de la commande dans Boxtal (Sandbox), puis décide.',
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
  return { id: row.id, purpose: row.purpose ?? 'order', attempt: row.attempt, state: row.state, mode: row.mode, method: row.method, offer: row.offer, carrier: carrierName(row.offer),
    external_id: row.external_id, boxtal_id: row.boxtal_id, boxtal_status: row.boxtal_status,
    price_ht_cents: row.price_ht_cents, price_ttc_cents: row.price_ht_cents === null ? null : Math.round(row.price_ht_cents * 1.2),
    documents: Boolean(row.documents_at), requested_at: iso(row.requested_at), updated_at: iso(row.updated_at),
    tracking: row.tracking_status ? { status: row.tracking_status, text: TRACKING_TEXTS[row.tracking_status] ?? row.tracking_status,
      number: row.tracking_number, url: row.tracking_url, at: row.tracking_at ? iso(row.tracking_at) : null, final: Boolean(row.final) } : null,
    error: row.error_code ? { code: row.error_code, field: row.error_field, text: labelErrorText(row.error_code, row.error_field) } : null,
    actions: { document: boxtalReady && row.state === 'created', refresh: boxtalReady && ['created', 'cancel_requested'].includes(row.state) && !row.final,
      cancel: boxtalReady && row.state === 'created' && !row.final && [null, undefined, 'ANNOUNCED'].includes(row.tracking_status), decide: row.state === 'uncertain' } };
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
function noticeOf(deps, what, label, order, extra = '') {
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
  return { kind: KINDS[what], ref, level: t[0], title: t[1], body: t[2] };
}
const say = (deps, what, label, order, extra = '') => deps.notify(noticeOf(deps, what, label, order, extra));

const and = (a, b) => ({ sql: `(${a.sql}) AND (${b.sql})`, binds: [...a.binds, ...b.binds] });
const auditIf = (db, when, now, actor, action, target, result) => sql(db, `INSERT INTO audit_log (at, actor, action, target, result)
  SELECT ?, ?, ?, ?, ? WHERE ${when.sql}`, now, actor, action, target, result, ...when.binds);
// Transition d'un bordereau et toutes ses suites dans UN lot D1. La mise à jour, gardée par l'état
// attendu (`guard`), pose une marque unique et augmente la version ; journal, ligne de compatibilité,
// étapes de commande, e-mail et notifications ne sont écrits que si cette marque est celle de la
// ligne (transition appliquée). Une panne n'importe où dans le lot n'écrit rien : le renvoi (webhook,
// relève, balayage, nouvel essai) rejoue la transition et ses notifications ensemble, sans doublon
// (clés uniques). `after(when, now)` : instructions dépendantes ; `notices` : notifications.
async function transition(env, deps, { label, set = {}, guard = '1', guardBinds = [], after = () => [], notices = [] }) {
  const { db } = env;
  const now = deps.now();
  const mark = uuid();
  const keys = Object.keys(set);
  const update = sql(db, `UPDATE shipping_labels SET ${[...keys.map((k) => `${k} = ?`), 'mark = ?', 'rev = rev + 1', 'updated_at = ?'].join(', ')}
    WHERE id = ? AND (${guard})`, ...keys.map((k) => set[k]), mark, now, label.id, ...guardBinds);
  const when = { sql: 'EXISTS (SELECT 1 FROM shipping_labels WHERE id = ? AND mark = ?)', binds: [label.id, mark] };
  const statements = [update, ...after(when, now)];
  // Notifieur de production : notifications dans le même lot. Banc dont le notifieur est remplacé :
  // notifications envoyées après le lot (ancien comportement), seulement si la transition a eu lieu.
  const inBatch = typeof deps.notify?.statements === 'function';
  if (inBatch && notices.length) statements.push(...(await deps.notify.statements(notices.map((n) => ({ ...n, when: n.when ? and(when, n.when) : when })))));
  const done = await batch(db, statements);
  const applied = (done[0].meta?.changes ?? 0) > 0;
  if (applied && !inBatch) for (const n of notices) await deps.notify(n);
  return { applied, mark, now, when };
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
  await transition(env, deps, { label,
    set: { state: 'created', boxtal_id: created.id, boxtal_status: created.status, price_ht_cents: created.price_ht_cents, error_code: null, error_field: null },
    guard: `state IN ('requesting', 'uncertain')`,
    after: (when, now) => [...(label.order_id ? [shipmentBought(db, label.order_id, created.id, now)] : []),
      auditIf(db, when, now, actor, 'label_created', order ? orderName(order) : label.external_id, `sandbox ${created.id}`)],
    notices: [noticeOf(deps, 'created', { ...label, price_ht_cents: created.price_ht_cents }, order)] });
  return { result: 'created', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
}

// Politique « Coupé » (boxtal_mode = off) : aucun appel vers Boxtal, ni écriture (bordereau, annulation,
// abonnement) ni lecture (PDF, relève, devis, points relais) ; seul « Vérifier la connexion » (lecture
// seule, demandée par le fondateur) reste permis. Vérifié côté serveur pour chaque route, pas
// seulement par les boutons masqués. Clés absentes ou environnement refusé : non configuré.
async function boxtalReady(env, deps, settings = null) {
  const status = boxtalStatus(env, settings ?? (await getSettings(env.db)));
  if (status.reason === 'off') throw fail('shipping_off');
  if (!status.ready || !deps.boxtal) throw fail('not_configured', { reason: status.reason ?? 'client' });
  return status;
}

async function preconditions(env, deps) {
  const settings = await getSettings(env.db);
  await boxtalReady(env, deps, settings);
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
    await transition(env, deps, { label, set: { state: 'uncertain', error_code: ERROR_TEXTS[code] ? code : 'interrupted', error_field: null }, guard: `state = 'requesting'`,
      after: (when, at) => [auditIf(db, when, at, actor, 'label_uncertain', target, code)], notices: [noticeOf(deps, 'uncertain', label, order)] });
    return { result: 'uncertain', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
  }
  // Refus net (auth, quota, données) ou requête jamais partie : Boxtal n'a rien créé.
  const code = kind === 'auth' ? 'auth' : kind === 'rate_limited' ? 'rate_limited' : kind === 'not_sent' ? 'not_sent' : error.code ?? `http_${error.status ?? 400}`;
  const notices = kind === 'auth' ? [noticeOf(deps, 'auth', label, order)]
    : kind === 'rejected' ? [noticeOf(deps, 'rejected', label, order, labelErrorText(code, error.field ?? null))] : [];
  await transition(env, deps, { label, set: { state: kind === 'rejected' ? 'rejected' : 'failed', error_code: code, error_field: error.field ?? null }, guard: `state = 'requesting'`,
    after: (when, at) => [...(label.order_id ? [shipmentFreed(db, label.order_id, at)] : []), auditIf(db, when, at, actor, 'label_refused', target, code)], notices });
  return { result: kind === 'rejected' ? 'rejected' : 'failed', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
}

// Bordereau « en cours » depuis plus de 2 minutes (Worker arrêté pendant l'appel) : à vérifier.
// Chaque passage et son alerte critique dans le même lot : sans base au mauvais moment, le bordereau
// reste « en cours » et le balayage suivant refait les deux.
export async function sweepLabels(env, deps) {
  const { db } = env;
  const now = deps.now();
  const rows = await all(db, `SELECT id, order_id, attempt, offer, external_id FROM shipping_labels WHERE state = 'requesting' AND requested_at <= ?
    ORDER BY requested_at LIMIT 10`, now - REQUEST_STALE);
  let done = 0;
  for (const row of rows) {
    if (!fits(deps, COST.labelAlert)) break;
    const { applied } = await transition(env, deps, { label: row, set: { state: 'uncertain', error_code: 'interrupted' }, guard: `state = 'requesting' AND requested_at <= ?`,
      guardBinds: [now - REQUEST_STALE], notices: [noticeOf(deps, 'uncertain', row, await orderOf(db, row))] });
    if (applied) done += 1;
  }
  return done;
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
    const { applied } = await transition(env, deps, { label, set: { state: 'failed', error_code: 'founder_absent', decided_at: now }, guard: `state = 'uncertain'`,
      after: (when, at) => [...(label.order_id ? [shipmentFreed(db, label.order_id, at)] : []), auditIf(db, when, at, actor, 'label_decided', target, 'absent')] });
    if (!applied) throw fail('label_not_uncertain');
    return labelView(await labelById(db, label.id), { boxtalReady: true });
  }
  if (decision !== 'exists' || typeof boxtalRef !== 'string' || !/^[A-Za-z0-9_-]{4,60}$/.test(boxtalRef.trim())) throw fail('invalid_request', { field: 'boxtal_ref' });
  await boxtalReady(env, deps); // relecture chez Boxtal : interdite quand Boxtal est coupé
  let found;
  try {
    found = await deps.boxtal.getOrder(boxtalRef.trim());
  } catch (error) {
    if (error instanceof BoxtalError && ['not_found', 'rejected'].includes(error.kind)) throw fail('boxtal_ref_unknown');
    throw fail('service_unavailable');
  }
  if (found.status === 'CANCELLED') throw fail('boxtal_ref_unknown');
  try {
    const { applied } = await transition(env, deps, { label, set: { state: 'created', boxtal_id: found.id, boxtal_status: found.status, price_ht_cents: found.price_ht_cents,
      error_code: null, decided_at: now }, guard: `state = 'uncertain'`,
    after: (when, at) => [...(label.order_id ? [shipmentBought(db, label.order_id, found.id, at)] : []), auditIf(db, when, at, actor, 'label_decided', target, `exists ${found.id}`)] });
    if (!applied) throw fail('label_not_uncertain');
  } catch (error) {
    if (error.dbCode === 'unique_failed') throw fail('invalid_request', { field: 'boxtal_ref' });
    throw error;
  }
  return labelView(await labelById(db, label.id), { boxtalReady: true });
}

// Annulation avant dépôt (Face ID). Issue inconnue : reste « annulation demandée », relue chez Boxtal.
// Annulation avant dépôt seulement : refusée dès qu'un statut de transport (autre que « annoncé ») ou
// un état final est enregistré, vérifié aussi par la base au moment d'écrire.
const CANCELLABLE = `state = 'created' AND final = 0 AND COALESCE(tracking_status, 'ANNOUNCED') = 'ANNOUNCED'`;
export async function cancelLabel(env, deps, { orderId = null, labelId = null, actor = 'fondateur' }) {
  const { db } = env;
  await boxtalReady(env, deps);
  const label = await labelFor(db, { orderId, labelId, state: 'created' });
  const view = labelView(label, { boxtalReady: true });
  if (!view?.actions.cancel) throw fail('label_not_cancellable');
  const order = await orderOf(db, label);
  const target = order ? orderName(order) : label.external_id;
  const claim = await transition(env, deps, { label, set: { state: 'cancel_requested' }, guard: CANCELLABLE });
  if (!claim.applied) throw fail('label_not_cancellable');
  try {
    await deps.boxtal.cancelOrder(label.boxtal_id);
  } catch (error) {
    if (error instanceof BoxtalError && ['rejected', 'not_found', 'auth', 'rate_limited', 'not_sent'].includes(error.kind)) {
      await transition(env, deps, { label, set: { state: 'created', error_code: error.kind === 'rejected' ? 'cancel_refused' : error.kind }, guard: `state = 'cancel_requested'`,
        after: (when, at) => [auditIf(db, when, at, actor, 'label_cancel', target, `refuse ${error.code ?? error.kind}`)] });
      return { result: 'refused', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
    }
    await batch(db, [audit(db, deps.now(), actor, 'label_cancel', target, 'incertaine')]);
    return { result: 'uncertain', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
  }
  await finishCancel(env, deps, label, order, actor);
  return { result: 'cancelled', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
}
async function finishCancel(env, deps, label, order, actor) {
  const { db } = env;
  await transition(env, deps, { label, set: { state: 'cancelled', boxtal_status: 'CANCELLED', error_code: null }, guard: `state = 'cancel_requested'`,
    after: (when, at) => [...(label.order_id ? [shipmentFreed(db, label.order_id, at)] : []),
      auditIf(db, when, at, actor, 'label_cancelled', order ? orderName(order) : label.external_id, label.boxtal_id)],
    notices: [noticeOf(deps, 'cancelled', label, order)] });
}

// Lien du bordereau (PDF signé par Boxtal, à durée limitée) : demandé à chaque ouverture, jamais
// stocké ; il contient l'adresse du client, d'où Face ID et l'entrée au journal.
export async function labelDocument(env, deps, { orderId = null, labelId = null, actor = 'fondateur' }) {
  const { db } = env;
  await boxtalReady(env, deps);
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
// Ordre de progression, utilisé quand une date manque ou à date égale : un statut de rang inférieur
// ne remplace jamais le statut retenu. Livré et retourné sont finals : plus rien ne les change.
const PROGRESS = { ANNOUNCED: 0, SHIPPED: 1, IN_TRANSIT: 2, EXCEPTION: 2, OUT_FOR_DELIVERY: 3, FAILED_ATTEMPT: 3,
  REACHED_DELIVERY_PICKUP_POINT: 4, DELIVERED: 5, RETURNED: 5 };
const FINAL_STATUSES = new Set(['DELIVERED', 'RETURNED']);
// Date du transporteur (« 2026-11-28 14:00:00 », ISO avec ou sans fuseau) en secondes. Sans fuseau,
// lue comme UTC : elle ne sert qu'à ordonner les statuts d'un même colis. Absente ou illisible : null
// (le schéma de Boxtal ne la rend pas obligatoire).
export function providerTime(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(value.trim());
  if (!m) return null;
  const zone = !m[7] || m[7] === 'Z' ? 'Z' : m[7].includes(':') ? m[7] : `${m[7].slice(0, 3)}:${m[7].slice(3)}`;
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}${zone}`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
// Décision pour un statut reçu, d'après la ligne lue (fonction pure) :
// - « stale » : plus ancien que le statut retenu ; de rang inférieur sans dates comparables ; reçu
//   après un état final (livré, retourné), y compris un retour après livraison : rien ne change.
// - « incident » : incident de transport signalé APRÈS un état final (et pas plus ancien que lui) :
//   alerte une seule fois, sans changer le statut retenu ni rouvrir aucune action.
// - « same » : même statut, même date ou sans date : rien ne change ; les notifications de ce statut
//   qui manqueraient sont réémises (sans doublon).
// - « apply » : nouveau statut retenu (plus récent, ou de rang supérieur ou égal à date égale ou
//   inconnue : reprise après une tentative manquée, incident puis remise en route).
export function trackingDecision(row, status, at) {
  const current = row.tracking_status ?? null;
  if (!current) return 'apply';
  const since = row.tracking_event_at ?? null;
  const comparable = at !== null && since !== null;
  if (status === current && (!comparable || at === since)) return 'same';
  if (row.final) return INCIDENTS.has(status) && (!comparable || at > since) ? 'incident' : 'stale';
  if (comparable && at !== since) return at > since ? 'apply' : 'stale';
  return PROGRESS[status] >= PROGRESS[current] ? 'apply' : 'stale';
}
// Nouvel incident (une alerte) : passage dans un état d'incident, autre incident, ou même incident à
// une date strictement plus récente. Après un état final, un incident n'est nouveau que si son
// identité (statut et date du transporteur) diffère du dernier. Le même incident relu (webhook,
// relèves), daté ou non, n'en crée jamais un autre.
const incidentKey = (status, at) => `${status}|${at ?? ''}`;
const newIncident = (row, status, at) => INCIDENTS.has(status) && (row.final
  ? incidentKey(status, at) !== (row.incident_key ?? null)
  : !INCIDENTS.has(row.tracking_status ?? '') || status !== row.tracking_status
    || (at !== null && row.tracking_event_at !== null && row.tracking_event_at !== undefined && at > row.tracking_event_at));

// Suivi d'un colis (webhook TRACKING_CHANGED ou relève) : statut, numéro et lien du transporteur ;
// pour une commande, étapes (expédiée, remise, retournée) une seule fois, e-mail d'expédition au
// client, étape de la ligne de compatibilité et alertes Discord et iPhone, TOUT dans le lot de la
// transition (tout ou rien). Écriture gardée par la version lue (concurrence optimiste) : deux
// événements simultanés, ou une lecture ancienne suivie d'un lot plus récent, ne font jamais
// reculer le suivi ; la décision est recalculée sur la ligne à jour (4 essais, puis erreur : le
// webhook répond 500 et Boxtal le renvoie). Bordereau d'essai : seul le bordereau est mis à jour.
export async function applyTracking(env, deps, label, trackings) {
  const { db } = env;
  const t = (Array.isArray(trackings) ? trackings : []).find((x) => typeof x?.status === 'string') ?? null;
  if (!t || !(t.status in TRACKING_TEXTS)) return null;
  const order = label.order_id ? await one(db, 'SELECT id, number, reference, source, status, shipping_method FROM orders WHERE id = ?', label.order_id) : null;
  if (label.order_id && !order) return null;
  const at = providerTime(t.trackingDateTime);
  const number = typeof t.trackingNumber === 'string' && /^[A-Za-z0-9-]{4,40}$/.test(t.trackingNumber) ? t.trackingNumber : null;
  const url = trackingUrl(t.packageTrackingUrl);
  const mapped = TRACKING_MAP[t.status] ?? null;
  const carrier = carrierName(label.offer);
  const shipped = order && mapped ? `EXISTS (SELECT 1 FROM shipments WHERE order_id = ? AND label_status = 'bought')` : null;
  const notices = (seq) => [
    ...(order && mapped ? [{ ...trackingNoticeFor(mapped, { method: order.shipping_method, name: orderName(order) }), ref: order.id, when: { sql: shipped, binds: [order.id] } }] : []),
    ...(INCIDENTS.has(t.status) ? [{ kind: 'parcel_incident', ref: `${label.id}:incident:${seq}`, level: 'warning',
      title: `${order ? `Colis ${orderName(order)}` : 'Colis d’essai'} : ${TRACKING_TEXTS[t.status].toLowerCase()}`, body: `${carrier}. Détail dans Boxtal ; aucune donnée de client ici.` }] : []),
  ];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const row = attempt === 0 && 'rev' in label ? label : await labelById(db, label.id);
    if (!row || !['created', 'cancel_requested'].includes(row.state)) return null;
    const decision = trackingDecision(row, t.status, at);
    const now = deps.now();
    if (decision === 'stale' || (decision === 'incident' && !newIncident(row, t.status, at))) {
      await batch(db, [sql(db, 'UPDATE shipping_labels SET checked_at = ? WHERE id = ?', now, row.id)]);
      return null;
    }
    if (decision === 'incident') {
      // Après livraison ou retour : alerte seule, statut retenu inchangé (aucune étape, aucun e-mail).
      const seq = row.incident_seq + 1;
      const { applied } = await transition(env, deps, { label: row, set: { incident_seq: seq, incident_key: incidentKey(t.status, at), checked_at: now },
        guard: 'rev = ?', guardBinds: [row.rev], notices: notices(seq).filter((n) => n.kind === 'parcel_incident') });
      if (applied) return t.status;
      continue;
    }
    if (decision === 'same') {
      // Rien ne change ; notifications de ce statut réémises si elles manquent (clés uniques).
      const again = notices(row.incident_seq).map((n) => ({ ...n, when: n.when
        ? and(n.when, { sql: 'EXISTS (SELECT 1 FROM shipping_labels WHERE id = ? AND tracking_status = ?)', binds: [row.id, t.status] })
        : { sql: 'EXISTS (SELECT 1 FROM shipping_labels WHERE id = ? AND tracking_status = ?)', binds: [row.id, t.status] } }));
      const repair = typeof deps.notify?.statements === 'function' ? await deps.notify.statements(again) : [];
      // Date du transporteur apprise pour le statut retenu (il était sans date) : les suivants pourront
      // être ordonnés, et un même incident daté plus tard sera reconnu comme nouveau.
      await batch(db, [sql(db, 'UPDATE shipping_labels SET checked_at = ? WHERE id = ?', now, row.id),
        ...(at !== null && (row.tracking_event_at ?? null) === null
          ? [sql(db, `UPDATE shipping_labels SET tracking_event_at = ? WHERE id = ? AND tracking_status = ? AND tracking_event_at IS NULL`, at, row.id, t.status)] : []),
        ...repair]);
      return t.status;
    }
    const fresh = newIncident(row, t.status, at);
    const seq = fresh ? row.incident_seq + 1 : row.incident_seq;
    const { applied } = await transition(env, deps, { label: row,
      set: { tracking_status: t.status, tracking_event_at: at ?? row.tracking_event_at, tracking_number: number ?? row.tracking_number, tracking_url: url ?? row.tracking_url,
        tracking_at: now, final: t.isFinal === true || FINAL_STATUSES.has(t.status) ? 1 : 0, checked_at: now, incident_seq: seq,
        incident_key: fresh ? incidentKey(t.status, at) : row.incident_key ?? null },
      guard: `rev = ? AND state IN ('created', 'cancel_requested') AND final = 0`, guardBinds: [row.rev],
      after: (when, stamp) => {
        if (!order) return [];
        const statements = [];
        const shippable = `(SELECT status FROM orders WHERE id = ?) IN ('paid', 'partially_refunded')`;
        const once = (kind) => `NOT EXISTS (SELECT 1 FROM order_events WHERE order_id = ? AND kind = '${kind}')`;
        if (mapped) {
          statements.push(sql(db, `INSERT INTO order_events (order_id, kind, detail, actor, at) SELECT ?, 'shipped', ?, 'boxtal', ? WHERE ${shippable} AND ${once('shipped')} AND ${when.sql}`,
            order.id, JSON.stringify({ carrier, tracking: number, url, source: 'boxtal' }), stamp, order.id, order.id, ...when.binds));
          // E-mail « en route » : seulement pour un statut retenu en route ou en relais, jamais après livraison.
          if (['in_transit', 'available_at_relay'].includes(mapped) && order.source === 'storefront' && env.PUBLIC_ORIGIN && emailReady(env)) {
            statements.push(intentStatement(db, { kind: 'order_shipped', dedupe: `shipped:${order.id}`, ref: order.id, now: stamp,
              when: `EXISTS (SELECT 1 FROM order_events WHERE order_id = ? AND kind = 'shipped') AND ${when.sql}`, params: [order.id, ...when.binds] }));
          }
          statements.push(shipmentTrackingStatement(db, { orderId: order.id, status: mapped, now: stamp, when }));
        }
        if (mapped === 'delivered') {
          statements.push(sql(db, `INSERT INTO order_events (order_id, kind, detail, actor, at) SELECT ?, 'delivered', ?, 'boxtal', ? WHERE ${shippable} AND ${once('delivered')} AND ${when.sql}`,
            order.id, JSON.stringify({ source: 'boxtal' }), stamp, order.id, order.id, ...when.binds));
        }
        if (mapped === 'returned') {
          statements.push(sql(db, `INSERT INTO order_events (order_id, kind, detail, actor, at) SELECT ?, 'returned', ?, 'boxtal', ? WHERE ${once('returned')} AND ${when.sql}`,
            order.id, JSON.stringify({ source: 'boxtal' }), stamp, order.id, ...when.binds));
        }
        return statements;
      },
      notices: notices(seq) });
    if (applied) return t.status;
  }
  throw new Error('tracking_contention'); // webhook : 500, Boxtal renverra ; relève : essai suivant
}

// Relève de secours (tâche planifiée, puis bouton « Actualiser ») : bordereaux confirmés dont le
// suivi n'est pas terminé, et annulations dont l'issue est inconnue. Lectures seules chez Boxtal.
export async function refreshLabel(env, deps, label, { settings = null } = {}) {
  const { db } = env;
  await boxtalReady(env, deps, settings);
  const now = deps.now();
  const order = await orderOf(db, label);
  if (label.state === 'cancel_requested') {
    const found = await deps.boxtal.getOrder(label.boxtal_id);
    if (found.status === 'CANCELLED') return finishCancel(env, deps, label, order, 'boxtal');
    await transition(env, deps, { label, set: { state: 'created', checked_at: now }, guard: `state = 'cancel_requested'` });
    return null;
  }
  if (!label.documents_at) {
    const docs = await deps.boxtal.documents(label.boxtal_id);
    if (docs.some((d) => d?.type === 'LABEL')) {
      await transition(env, deps, { label, set: { documents_at: now }, guard: `documents_at IS NULL`,
        notices: label.state === 'created' ? [noticeOf(deps, 'ready', label, order)] : [] });
    }
  }
  const trackings = await deps.boxtal.tracking(label.boxtal_id);
  if (!trackings.length) {
    await batch(db, [labelSet(db, label.id, { checked_at: now }, '1', now)]);
    return null;
  }
  return applyTracking(env, deps, await labelById(db, label.id), trackings);
}
export async function pollShipments(env, deps, { limit = 3 } = {}) {
  const { db } = env;
  if (!deps.boxtal) return 0;
  const settings = await getSettings(db);
  if (!boxtalStatus(env, settings).ready) return 0; // Coupé : aucune relève
  const now = deps.now();
  const rows = await all(db, `SELECT * FROM shipping_labels WHERE state IN ('created', 'cancel_requested') AND final = 0
    AND (checked_at IS NULL OR checked_at <= ?) ORDER BY COALESCE(checked_at, 0), requested_at LIMIT ?`, now - POLL_EVERY, limit);
  let done = 0;
  for (const row of rows) {
    if (!fits(deps, COST.boxtalPoll)) break;
    try {
      await refreshLabel(env, deps, row, { settings });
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
// Événement à signature vérifiée (routes.mjs). Chaque effet est une transition atomique avec ses
// notifications ; l'événement n'est noté traité qu'à la fin : une panne en cours de route donne 500
// et le renvoi de Boxtal rejoue ce qui manque, sans doublon (gardes d'état, étapes uniques, clés de
// notification). Boxtal coupé : l'information sur les colis déjà créés est appliquée (aucun appel).
// `callbackUrl` : adresse de ce webhook ; un événement bien signé prouve que l'abonnement de ce type
// utilise le secret actuel (verified_at).
export async function applyBoxtalEvent(env, deps, event, digest, { callbackUrl = null } = {}) {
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
        // « requesting » : la réponse de création est seulement en retard ; ce webhook est la création
        // elle-même (une seule notification « créé » ; la réponse tardive ne refera rien).
        await transition(env, deps, { label, set: { state: 'created', boxtal_id: ref, error_code: null }, guard: `state IN ('requesting', 'uncertain') AND boxtal_id IS NULL`,
          after: (when, at) => [...(label.order_id ? [shipmentBought(db, label.order_id, ref, at)] : []), auditIf(db, when, at, 'boxtal', 'label_recovered', target, ref)],
          notices: [noticeOf(deps, label.state === 'uncertain' ? 'recovered' : 'created', label, order)] });
        result = 'recovered';
      } else if (['failed', 'rejected'].includes(label.state)) {
        if (await otherActive(db, label)) {
          await transition(env, deps, { label, set: { boxtal_id: ref, error_code: 'exists_after_all' }, guard: 'boxtal_id IS NULL',
            after: (when, at) => [auditIf(db, when, at, 'boxtal', 'label_duplicate', target, ref)], notices: [noticeOf(deps, 'duplicate', label, order)] });
          result = 'duplicate';
        } else {
          await transition(env, deps, { label, set: { state: 'created', boxtal_id: ref, error_code: null }, guard: `state IN ('failed', 'rejected') AND boxtal_id IS NULL`,
            after: (when, at) => [...(label.order_id ? [shipmentBought(db, label.order_id, ref, at)] : []), auditIf(db, when, at, 'boxtal', 'label_recovered', target, ref)],
            notices: [noticeOf(deps, 'recovered', label, order)] });
          result = 'recovered';
        }
      }
      label = await labelById(db, label.id);
    }
    if (type === 'DOCUMENT_CREATED') {
      const docs = Array.isArray(event.payload?.documents) ? event.payload.documents : [];
      if (docs.some((d) => d?.type === 'LABEL') && !label.documents_at) {
        await transition(env, deps, { label, set: { documents_at: now }, guard: 'documents_at IS NULL',
          notices: label.state === 'created' ? [noticeOf(deps, 'ready', label, order)] : [] });
      }
    } else if (['created', 'cancel_requested'].includes(label.state)) {
      await applyTracking(env, deps, label, event.payload?.trackings);
    }
  }
  // Signature vérifiée avec le secret actuel du Worker : l'abonnement de ce type utilise ce secret.
  // Son empreinte est notée ; une rotation ultérieure du secret sera donc reconnue, même pour un
  // abonnement retrouvé dans la liste de Boxtal (créé sans réponse).
  const app = callbackUrl ? await appFingerprint(env) : null;
  const fp = app ? await secretFingerprint(env.BOXTAL_WEBHOOK_SECRET) : null;
  await batch(db, [sql(db, `INSERT INTO boxtal_events (id, type, label_id, received_at, result) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    eventId, type, label?.id ?? null, now, result), sql(db, `UPDATE settings SET value = ? WHERE key = 'boxtal_last_webhook_at'`, String(now)),
  ...(app && fp ? [sql(db, `UPDATE boxtal_subscriptions SET verified_at = ?, secret_fp = ? WHERE app_fp = ? AND event_type = ? AND callback_url = ?`,
    now, fp, app, type, callbackUrl)] : [])]);
  return { result };
}

// ---------- abonnements, contrôle, tarifs ----------
export const EVENT_TYPES = ['DOCUMENT_CREATED', 'TRACKING_CHANGED'];
export const SUBSCRIPTION_LEASE = 60; // secondes : une seule instance crée un abonnement à la fois
const SUBSCRIPTION_PROBLEMS = ['suspended', 'secret_changed', 'duplicate', 'uncertain', 'in_progress', 'failed'];
const SUBSCRIPTION_ERRORS = { suspended: 'subscription_suspended', secret_changed: 'subscription_secret_changed', duplicate: 'subscription_duplicate',
  uncertain: 'subscription_uncertain', in_progress: 'subscription_in_progress', failed: 'service_unavailable', auth: 'boxtal_auth' };

// Abonnements aux webhooks (STUDIO, Face ID), coordonnés en base : au plus un abonnement ACTIF par
// application (empreinte de la clé), type d'événement et adresse de rappel, même avec deux appareils
// ou des réponses perdues. Une lecture préalable n'est pas un verrou : pour chaque type sans
// abonnement actif, un bail est pris en base (une seule instance), la liste de Boxtal est RELUE après
// le bail, et l'abonnement n'est créé que s'il manque toujours. Réponse perdue : « uncertain », bail
// gardé jusqu'à son terme, puis Boxtal relu avant toute nouvelle création (aucune clé d'idempotence
// n'est supposée chez Boxtal). Suspendu chez Boxtal, en double, ou secret du Worker changé depuis la
// création : échec explicite, jamais un faux « actif » ni un abonnement de plus. Le secret est celui
// du Worker, jamais affiché ; seule son empreinte est gardée.
export async function ensureSubscriptions(env, deps, { callbackUrl, actor = 'fondateur' }) {
  const { db } = env;
  await boxtalReady(env, deps);
  if (typeof env.BOXTAL_WEBHOOK_SECRET !== 'string' || env.BOXTAL_WEBHOOK_SECRET.length < 32) throw fail('shipping_not_ready', { field: 'webhook_secret' });
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?\/webhooks\/boxtal$/.test(callbackUrl)) throw fail('invalid_request', { field: 'callback' });
  const app = await appFingerprint(env);
  const fp = await secretFingerprint(env.BOXTAL_WEBHOOK_SECRET);
  const list = async () => {
    try {
      return await deps.boxtal.subscriptions();
    } catch (error) {
      throw fail(error instanceof BoxtalError && error.kind === 'auth' ? 'boxtal_auth' : 'service_unavailable');
    }
  };
  const rows = async () => Object.fromEntries((await all(db, 'SELECT * FROM boxtal_subscriptions WHERE app_fp = ? AND callback_url = ?', app, callbackUrl))
    .map((r) => [r.event_type, r]));
  // État d'un type chez Boxtal, d'après la liste lue et la ligne en base.
  const classify = (subs, type, row) => {
    const mine = subs.filter((x) => x?.callbackUrl === callbackUrl && x?.eventType === type);
    const active = mine.filter((x) => x.status === 'ACTIVE');
    if (active.length > 1) return { state: 'duplicate', id: null };
    if (active.length === 1) {
      const id = shortRef(active[0].id);
      const known = row && row.boxtal_id === id ? row.secret_fp : null;
      return known && known !== fp ? { state: 'secret_changed', id } : { state: 'active', id, fp: known };
    }
    const suspended = mine.find((x) => x.status === 'SUSPENDED');
    return suspended ? { state: 'suspended', id: shortRef(suspended.id) } : { state: 'missing', id: null };
  };
  const now = deps.now();
  const token = uuid();
  // Ligne observée dans la liste de Boxtal (abonnement présent : actif, suspendu, en double) : la liste
  // fait foi, même pendant le bail d'une autre instance (aucune création n'en découle) ; le bail est
  // levé. Empreinte du secret et preuve par webhook gardées si c'est le même abonnement (ou si la ligne
  // n'en connaissait aucun : réponse de création perdue), effacées pour un autre abonnement.
  const same = 'boxtal_subscriptions.boxtal_id IS excluded.boxtal_id OR boxtal_subscriptions.boxtal_id IS NULL';
  const observe = (type, state, id, secret = null, code = null) => sql(db, `INSERT INTO boxtal_subscriptions (app_fp, event_type, callback_url, state, boxtal_id, secret_fp, error_code, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (app_fp, event_type, callback_url) DO UPDATE SET state = excluded.state, boxtal_id = excluded.boxtal_id,
      secret_fp = CASE WHEN ${same} THEN COALESCE(boxtal_subscriptions.secret_fp, excluded.secret_fp) ELSE excluded.secret_fp END,
      verified_at = CASE WHEN ${same} THEN boxtal_subscriptions.verified_at ELSE NULL END,
      error_code = excluded.error_code, updated_at = excluded.updated_at, lease_owner = NULL, lease_until = NULL`,
  app, type, callbackUrl, state, id, secret, code, now);
  const problems = [];
  let provider = await list();
  let known = await rows();
  const observed = [];
  const claimed = [];
  for (const type of EVENT_TYPES) {
    const c = classify(provider, type, known[type]);
    if (c.state !== 'missing') {
      // Actif chez Boxtal (même en double ou avec un ancien secret) ou suspendu : noté tel quel, problème à part.
      observed.push(observe(type, c.state === 'suspended' ? 'suspended' : 'active', c.id, null, c.state === 'active' ? null : c.state));
      if (c.state !== 'active') problems.push({ event: type, code: c.state });
      continue;
    }
    const claim = await one(db, `INSERT INTO boxtal_subscriptions (app_fp, event_type, callback_url, state, lease_owner, lease_until, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?) ON CONFLICT (app_fp, event_type, callback_url) DO UPDATE SET lease_owner = excluded.lease_owner,
        lease_until = excluded.lease_until, updated_at = excluded.updated_at
      WHERE boxtal_subscriptions.lease_until IS NULL OR boxtal_subscriptions.lease_until <= ? RETURNING lease_owner`,
    app, type, callbackUrl, token, now + SUBSCRIPTION_LEASE, now, now);
    if (claim?.lease_owner === token) claimed.push(type);
    else problems.push({ event: type, code: 'in_progress' });
  }
  if (observed.length) await batch(db, observed);
  let created = 0;
  if (claimed.length) {
    provider = await list(); // relue APRÈS le bail : une création faite entre-temps par une autre instance est vue
    known = await rows();
    for (const type of claimed) {
      const c = classify(provider, type, known[type]);
      if (c.state !== 'missing') {
        await batch(db, [observe(type, c.state === 'suspended' ? 'suspended' : 'active', c.id, null, c.state === 'active' ? null : c.state)]);
        if (c.state !== 'active') problems.push({ event: type, code: c.state });
        continue;
      }
      const mine = `app_fp = ? AND event_type = ? AND callback_url = ? AND lease_owner = ?`;
      try {
        const sub = await deps.boxtal.subscribe({ eventType: type, callbackUrl, webhookSecret: env.BOXTAL_WEBHOOK_SECRET });
        created += 1;
        // Nouvel abonnement, créé avec le secret actuel : empreinte connue, aucune preuve par webhook encore.
        await batch(db, [sql(db, `UPDATE boxtal_subscriptions SET state = 'active', boxtal_id = ?, secret_fp = ?, verified_at = NULL, error_code = NULL,
          lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE ${mine}`, shortRef(sub.id), fp, deps.now(), app, type, callbackUrl, token)]);
      } catch (error) {
        const uncertain = !(error instanceof BoxtalError) || error.kind === 'uncertain';
        const code = uncertain ? 'uncertain' : error.kind === 'auth' ? 'auth' : 'failed';
        // Issue inconnue : bail gardé jusqu'à son terme ; Boxtal sera relu avant toute nouvelle création.
        // L'abonnement précédent de la ligne n'existe plus chez Boxtal (relu absent) : son identité est effacée.
        await batch(db, [sql(db, `UPDATE boxtal_subscriptions SET state = ?, error_code = ?, boxtal_id = NULL, secret_fp = NULL, verified_at = NULL,
          updated_at = ?${uncertain ? '' : ', lease_owner = NULL, lease_until = NULL'} WHERE ${mine}`, uncertain ? 'uncertain' : 'failed', code, deps.now(),
        app, type, callbackUrl, token)]);
        problems.push({ event: type, code });
      }
    }
  }
  const final = await rows();
  const events = EVENT_TYPES.filter((type) => final[type]?.state === 'active' && !problems.some((x) => x.event === type));
  await batch(db, [audit(db, deps.now(), actor, 'boxtal_subscriptions', callbackUrl.replace(/^https:\/\//, ''),
    `${created} créé(s)${problems.length ? ` ; ${problems.map((x) => `${x.event}:${x.code}`).join(', ')}` : ''}`)]);
  if (problems.length) {
    const worst = problems.map((x) => x.code).sort((a, b) => SUBSCRIPTION_PROBLEMS.indexOf(a) - SUBSCRIPTION_PROBLEMS.indexOf(b))[0];
    throw fail(SUBSCRIPTION_ERRORS[worst] ?? 'service_unavailable', { created, events, problems });
  }
  return { created, events, unverified: events.filter((type) => !final[type].secret_fp && !final[type].verified_at) };
}
const shortRef = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(v) ? v : null);

// État des abonnements pour l'écran Expéditions et la santé du site (lecture en base, aucun appel).
async function subscriptionState(env, callbackUrl) {
  const app = await appFingerprint(env);
  if (!app) return { events: [], at: null, items: [] };
  const rows = await all(env.db, 'SELECT event_type, state, error_code, secret_fp, verified_at, updated_at FROM boxtal_subscriptions WHERE app_fp = ? AND callback_url = ?', app, callbackUrl);
  const fp = await secretFingerprint(env.BOXTAL_WEBHOOK_SECRET ?? '');
  const items = EVENT_TYPES.map((type) => {
    const r = rows.find((x) => x.event_type === type);
    const problem = r?.secret_fp && fp && r.secret_fp !== fp ? 'secret_changed' : r?.error_code ?? (r && r.state !== 'active' ? r.state : null);
    return { event: type, state: r?.state ?? 'missing', problem: problem ?? null, verified: Boolean(r?.verified_at), secret_proven: Boolean(r?.secret_fp && r.secret_fp === fp) };
  });
  const ok = items.filter((i) => i.state === 'active' && !i.problem);
  const at = rows.reduce((m, r) => Math.max(m, r.updated_at ?? 0), 0);
  return { events: ok.map((i) => i.event), at: at ? iso(at) : null, items };
}

// Devis Sandbox (API v1, la v3 n'en propose pas) : coût de chaque offre pour le colis réglé, du code
// postal de l'expéditeur à une destination, comparé au tarif payé par le client (4,90 € / 8,50 €).
// Marge = prix client TTC − coût TTC (sans SIRET ni franchise récupérable, la TVA n'est pas déduite).
export async function simulateRates(env, deps, { postcode, city }) {
  const settings = await getSettings(env.db);
  await boxtalReady(env, deps, settings);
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
  // Offres sans montant valide en euros écartées par parseQuote : jamais de marge supposée.
  return { parcel, from: { postcode: sender.postcode, city: sender.city }, to: { postcode, city: destination },
    relay: view(offers.find((o) => o.code === settings.boxtal_offer_relay) ?? null), home: view(offers.find((o) => o.code === settings.boxtal_offer_home) ?? null),
    cheapest: { relay: sorted.filter((o) => o.delivery === 'PICKUP_POINT').slice(0, 3).map(view), home: sorted.filter((o) => o.delivery === 'HOME').slice(0, 3).map(view) },
    count: offers.length, rejected: offers.rejected ?? 0, offer_codes: { relay: settings.boxtal_offer_relay, home: settings.boxtal_offer_home } };
}

// ---------- écran Expéditions de STUDIO ----------
export async function shippingOverview(env, deps, { callbackUrl }) {
  const { db } = env;
  const settings = await getSettings(db);
  const status = boxtalStatus(env, settings);
  const sender = await readSender(env, settings);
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
  subscriptions: await subscriptionState(env, callbackUrl), callback_url: callbackUrl,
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

// « Vérifier la connexion » : seule lecture permise quand Boxtal est coupé (demandée par le fondateur,
// aucune création). Jamais hors des environnements autorisés (pas de client).
export async function checkBoxtal(env, deps) {
  if (!deps.boxtal) throw fail('not_configured', { reason: env?.ENVIRONMENT === 'production' ? 'production_refused' : !sandboxAllowed(env) ? 'environment_refused' : 'keys_missing' });
  try {
    return { ok: true, categories: await deps.boxtal.check() };
  } catch (error) {
    return { ok: false, code: error instanceof BoxtalError ? `${error.kind}${error.status ? `_${error.status}` : ''}` : 'erreur' };
  }
}

// Ligne « Expéditions » de l'écran Santé.
export async function shippingHealth(env, settings, { callbackUrl = null } = {}) {
  const status = boxtalStatus(env, settings);
  if (!status.ready) {
    const why = { production_refused: 'Refusé en production (Sandbox uniquement dans cette version)', environment_refused: 'Refusé dans cet environnement (Sandbox réservé au TEST)',
      off: status.keys ? 'Clés Sandbox saisies ; Boxtal coupé dans Expéditions' : 'Boxtal non activé (Sandbox à configurer)',
      keys_missing: 'Clés Boxtal Sandbox à saisir' }[status.reason] ?? 'Non configuré';
    return { name: 'Expéditions Boxtal', state: ['production_refused', 'environment_refused'].includes(status.reason) ? 'alert' : 'todo', detail: why };
  }
  const attention = (await one(env.db, `SELECT COUNT(*) AS n FROM shipping_labels WHERE state IN ('uncertain', 'cancel_requested')`)).n;
  const relayError = settings.relay_last_error ? settings.relay_last_error.split(':')[0] : null;
  const parts = ['Sandbox actif (bordereaux fictifs)'];
  if (attention) parts.push(`${attention} bordereau(x) à vérifier`);
  if (relayError) parts.push(`dernière recherche de points relais en échec (${relayError})`);
  if (!env.BOXTAL_WEBHOOK_SECRET) parts.push('secret du webhook à saisir (suivi par relève seulement)');
  const items = callbackUrl ? (await subscriptionState(env, callbackUrl)).items : [];
  const subs = items.filter((i) => i.problem && i.state !== 'missing');
  const SUB_TEXTS = { suspended: 'suspendu chez Boxtal', secret_changed: 'secret du webhook changé depuis la création', duplicate: 'en double chez Boxtal',
    uncertain: 'création incertaine, à relancer', failed: 'création refusée', pending: 'création en cours', auth: 'clés refusées' };
  const named = (i) => `abonnement ${i.event === 'DOCUMENT_CREATED' ? 'bordereaux' : 'suivi'}`;
  for (const i of subs) parts.push(`${named(i)} : ${SUB_TEXTS[i.problem] ?? i.problem}`);
  // Abonnement retrouvé chez Boxtal sans réponse de création : actif, mais son secret n'est prouvé
  // qu'au premier webhook signé reçu (information, pas une alerte).
  for (const i of items.filter((x) => x.state === 'active' && !x.problem && !x.secret_proven)) parts.push(`${named(i)} : secret à confirmer par le premier webhook`);
  return { name: 'Expéditions Boxtal', state: attention || relayError || subs.length ? 'alert' : 'ok', detail: parts.join(' ; ') };
}
// ---------- restauration d'une sauvegarde ----------
// Une copie ne connaît pas les bordereaux achetés chez Boxtal APRÈS elle. À la restauration, chaque
// commande encore expédiable (payée, coordonnées présentes, ni expédiée, ni remise, ni retournée) sans
// bordereau actif reçoit un bordereau « à vérifier » (restored_backup) : l'index unique interdit alors
// tout nouvel achat pour elle tant que le fondateur n'a pas tranché sous Face ID, après recherche dans
// Boxtal (« il existe » avec la référence, relue chez Boxtal, ou « aucun envoi »), décision journalisée.
// Commandes, historique, preuves et accès sont conservés ; rien n'est racheté automatiquement.
export async function restoreShippingBarrier(db, now) {
  const tables = new Set(((await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all()).results ?? []).map((r) => r.name));
  if (!['shipping_labels', 'orders', 'order_contacts', 'order_events', 'settings'].every((t) => tables.has(t))) return 0;
  const home = (await db.prepare(`SELECT value FROM settings WHERE key = 'boxtal_offer_home'`).first())?.value ?? null;
  const rows = (await db.prepare(`SELECT o.id, o.number, o.reference, o.shipping_method, o.relay_id FROM orders o
    WHERE o.status IN ('paid', 'partially_refunded') AND o.shipping_method IN ('relay', 'home')
      AND EXISTS (SELECT 1 FROM order_contacts c WHERE c.order_id = o.id)
      AND NOT EXISTS (SELECT 1 FROM shipping_labels l WHERE l.order_id = o.id AND l.state IN ('requesting', 'uncertain', 'created', 'cancel_requested'))
      AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.kind IN ('shipped', 'delivered', 'returned'))`).all()).results ?? [];
  const statements = [];
  for (const o of rows) {
    const relay = o.shipping_method === 'relay' ? parseRelayId(o.relay_id) : null;
    const offer = relay ? relay.offer : home;
    if (!offer || (o.shipping_method === 'relay' && !relay)) continue; // jamais passée par Boxtal : rien à rapprocher
    statements.push(db.prepare(`INSERT INTO shipping_labels (id, order_id, purpose, attempt, external_id, mode, method, offer, pickup_point, state, error_code, requested_at, updated_at)
      SELECT ?, ?, 'order', (SELECT COALESCE(MAX(attempt), 0) + 1 FROM shipping_labels WHERE order_id = ?), ?, 'sandbox', ?, ?, ?, 'uncertain', 'restored_backup', ?, ?`)
      .bind(uuid(), o.id, o.id, `RESTAURATION-${o.number ? pad4(o.number) : o.reference}-${randomCode(6)}`, o.shipping_method, offer, relay?.code ?? null, now, now));
  }
  if (statements.length) await db.batch(statements);
  return statements.length;
}

export const _test = { openingDays, splitName, trackingUrl, senderFrom, SETTING_KEYS };
