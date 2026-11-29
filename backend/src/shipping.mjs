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
// - Coordonnées du client jamais en clair dans les tables, les journaux, Discord ou l'iPhone : elles
//   sont déchiffrées en mémoire au moment du bordereau seulement. Le bordereau (PDF) n'est ni stocké
//   ni mis en cache : son lien est demandé à Boxtal à chaque ouverture, sous Face ID. Le lien de suivi
//   du transporteur, lui, n'est pas anonyme (numéro de colis, parfois code postal) : gardé en clair
//   dans le bordereau et l'étape « expédiée », comme donnée liée à la commande ; jamais envoyé à
//   Discord ni à l'iPhone (docs/BOXTAL.md, section 5).
// - Restauration d'une copie ou retour arrière de la base : toutes les commandes de la copie sont
//   retenues, et un registre hors base (KV) note chaque tentative d'achat ; aucun bordereau avant ta
//   décision (restoreShippingBarrier, requestLabel).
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
  restored_backup: 'Base restaurée depuis une sauvegarde : un bordereau a peut-être été acheté après la copie.',
  ledger_mismatch: 'Un achat noté hors base est inconnu de la base : elle est revenue en arrière (Time Travel, base remplacée ou commande recréée).',
  ledger_unavailable: 'Registre hors base (KV) indisponible : rien n’a été envoyé à Boxtal, réessaie.',
};
export function labelErrorText(code, field) {
  if (!code) return null;
  if (code === 'ledger_mismatch' && field) return `${ERROR_TEXTS[code]} Référence notée : « ${field} ».`;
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
  // Retenue de restauration : la demande de bordereau pose un bordereau « à vérifier », sans achat.
  const held = Boolean(await one(env.db, `SELECT 1 AS held FROM shipping_restore_holds WHERE order_id = ? AND state = 'pending'`, order.id));
  return { boxtal: { ready: status.ready, mode: status.mode, reason: status.reason }, label: labelView(row, { boxtalReady: status.ready }),
    offer: offer ? { code: offer, carrier: carrierName(offer) } : null, restore_hold: held,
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
  ready: 'label_ready', recovered: 'label_recovered', duplicate: 'label_duplicate', auth: 'boxtal_auth', held: 'label_uncertain' };
function noticeOf(deps, what, label, order, extra = '') {
  const about = subject(order);
  const carrier = carrierName(label.offer);
  const t = {
    created: ['info', `Bordereau Sandbox créé : ${about}`, `${carrier}${label.price_ht_cents !== null && label.price_ht_cents !== undefined ? `, ${(label.price_ht_cents / 100).toFixed(2).replace('.', ',')} € HT` : ''}. Bordereau fictif, aucun achat réel.`],
    rejected: ['warning', `Bordereau refusé par Boxtal : ${about}`, `${extra} Rien n’a été acheté.`],
    uncertain: ['critical', `Bordereau à vérifier : ${about}`, 'Réponse de Boxtal perdue. Rien ne sera racheté automatiquement : vérifie dans Boxtal (Sandbox), puis décide dans STUDIO.'],
    held: ['critical', `Bordereau à vérifier : ${about}`, 'Base restaurée ou revenue en arrière : un bordereau a peut-être déjà été acheté pour cette commande. Rien n’est acheté : ouvre la commande dans STUDIO, cherche dans Boxtal (Sandbox) les références indiquées, puis décide.'],
    cancelled: ['info', `Bordereau annulé : ${about}`, `${carrier}. Un nouveau bordereau peut être demandé.`],
    ready: ['info', `Bordereau prêt à imprimer : ${about}`, `${carrier} (Sandbox). À ouvrir dans STUDIO.`],
    recovered: ['info', `Bordereau retrouvé : ${about}`, 'Boxtal a confirmé la commande d’expédition dont la réponse avait été perdue. Aucun second achat.'],
    duplicate: ['critical', `Deux bordereaux : ${about}`, 'Boxtal a confirmé un bordereau déclaré absent alors qu’un autre est actif : annule l’un des deux dans Boxtal.'],
    auth: ['critical', 'Clés Boxtal Sandbox refusées', 'Boxtal refuse les clés de l’application API v3. Bordereaux et suivi suspendus jusqu’à leur correction.'],
  }[what];
  const ref = what === 'auth' ? `boxtal:${new Date(deps.now() * 1000).toISOString().slice(0, 10)}`
    : `${label.id}${what === 'uncertain' ? `:${label.attempt}` : what === 'held' ? ':held' : ''}`;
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

// ---------- registre hors D1 des achats de bordereaux ----------
// Protection hors de la base (retour arrière par le Time Travel de Cloudflare, base remplacée ou
// restaurée) : chaque tentative d'achat d'un bordereau de commande est notée dans le KV `BACKUPS`
// AVANT l'appel à Boxtal, sous deux clés : la commande (ledger/label/<commande>) et, quand elle en a
// une, la vente Stripe (ledger/sale/<session>). La seconde couvre une commande absente de la base
// revenue en arrière puis recréée sous un autre identifiant par le rejeu du paiement (lien 1.0,
// import). Ni coordonnées ni lien de suivi : identifiant et référence du bordereau, instant. À la
// demande suivante, une tentative notée que la base ne connaît pas prouve un retour arrière :
// bordereau « à vérifier » (ledger_mismatch), jamais un second achat ; ta décision sous Face ID le
// tranche et met le registre à jour. KV illisible ou écriture refusée : aucun achat (échec sûr).
// Registre obligatoire hors des bancs d'essai (ENVIRONMENT « test ») : sans liaison KV, aucun achat.
const SALE_KEY = /^[A-Za-z0-9_:-]{6,200}$/;
const ledgerKeys = (order) => [`ledger/label/${order.id}`, ...(SALE_KEY.test(order.stripe_session_id ?? '') ? [`ledger/sale/${order.stripe_session_id}`] : [])];
const ledgerOf = (env) => (env.BACKUPS && typeof env.BACKUPS.get === 'function' && typeof env.BACKUPS.put === 'function' ? env.BACKUPS : null);
export const ledgerRequired = (env) => env.ENVIRONMENT !== 'test';
async function ledgerRead(env, order) {
  const kv = ledgerOf(env);
  if (!kv) return ledgerRequired(env) ? { ok: false, missing: true, entries: [] } : { ok: true, entries: [] };
  try {
    const entries = [];
    for (const key of ledgerKeys(order)) {
      const raw = await kv.get(key);
      if (raw === null || raw === undefined) continue;
      const entry = JSON.parse(raw);
      if (typeof entry?.label !== 'string') return { ok: false, entries: [] };
      entries.push(entry);
    }
    return { ok: true, entries };
  } catch {
    return { ok: false, entries: [] };
  }
}
async function ledgerWrite(env, order, label, now) {
  const kv = ledgerOf(env);
  if (!kv) return !ledgerRequired(env);
  try {
    const value = JSON.stringify({ v: 1, label: label.id, external: label.external_id, at: now });
    for (const key of ledgerKeys(order)) await kv.put(key, value);
    return true;
  } catch {
    return false;
  }
}

// Commande retenue (restauration, BX2-R1) ou tentative notée hors base et inconnue de la base
// (retour arrière) : bordereau « à vérifier », aucun appel à Boxtal ; décision du fondateur.
async function holdLabel(env, deps, { order, method, offer, point, actor, code, hint = null }) {
  const { db } = env;
  const now = deps.now();
  const id = uuid();
  // Référence de la tentative notée hors base (à chercher dans Boxtal), sans coordonnées.
  const noted = typeof hint === 'string' && /^[A-Za-z0-9_-]{4,80}$/.test(hint) ? hint : null;
  const insert = sql(db, `INSERT INTO shipping_labels (id, order_id, purpose, attempt, external_id, mode, method, offer, pickup_point, state, error_code, error_field, requested_at, updated_at)
    SELECT ?, ?, 'order', (SELECT COALESCE(MAX(attempt), 0) + 1 FROM shipping_labels WHERE order_id = ?), ?, 'sandbox', ?, ?, ?, 'uncertain', ?, ?, ?, ?`,
  id, order.id, order.id, `${code === 'restored_backup' ? 'RESTAURATION' : 'REGISTRE'}-${orderName(order)}-${randomCode(6)}`, method, offer, point, code, noted, now, now);
  const when = { sql: 'EXISTS (SELECT 1 FROM shipping_labels WHERE id = ?)', binds: [id] };
  const notice = noticeOf(deps, 'held', { id, offer }, order);
  const inBatch = typeof deps.notify?.statements === 'function';
  const statements = [insert, auditIf(db, when, now, actor, 'label_held', orderName(order), code),
    ...(inBatch ? await deps.notify.statements([{ ...notice, when }]) : [])];
  try {
    await batch(db, statements);
  } catch (error) {
    if (error.dbCode === 'unique_failed') {
      const current = await latestLabel(db, order.id);
      return { result: current?.state === 'created' ? 'already_created' : 'in_progress', label: labelView(current, { boxtalReady: true }) };
    }
    throw error;
  }
  if (!inBatch) await deps.notify(notice);
  return { result: 'held', label: labelView(await labelById(db, id), { boxtalReady: true }) };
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
  const point = relay?.code ?? null;
  // Registre hors D1 : chaque tentative notée (commande, vente Stripe) doit exister dans la base.
  const ledger = await ledgerRead(env, order);
  if (ledger.missing) throw fail('not_configured', { reason: 'ledger_missing' });
  if (!ledger.ok) throw fail('service_unavailable', { reason: 'ledger' });
  for (const entry of ledger.entries) {
    if (!(await labelById(db, entry.label))) return holdLabel(env, deps, { order, method, offer, point, actor, code: 'ledger_mismatch', hint: entry.external });
  }
  const now = deps.now();
  const id = uuid();
  const externalId = `SAYLESS-${orderName(order)}-${randomCode(4)}`;
  // Réservation du bordereau, refusée par la base si la commande est retenue après une restauration.
  const free = `NOT EXISTS (SELECT 1 FROM shipping_restore_holds h WHERE h.order_id = o.id AND h.state = 'pending')`;
  let claim;
  try {
    claim = await batch(db, [
      sql(db, `INSERT INTO shipping_labels (id, order_id, purpose, attempt, external_id, mode, method, offer, pickup_point, state, requested_at, updated_at)
        SELECT ?, o.id, 'order', (SELECT COALESCE(MAX(attempt), 0) + 1 FROM shipping_labels WHERE order_id = o.id), ?, 'sandbox', ?, ?, ?, 'requesting', ?, ?
        FROM orders o WHERE o.id = ? AND o.status IN ('paid', 'partially_refunded') AND ${free}`, id, externalId, method, offer, point, now, now, orderId),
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
  if (!claim[0].meta.changes) {
    const held = await one(db, `SELECT 1 AS held FROM shipping_restore_holds WHERE order_id = ? AND state = 'pending'`, orderId);
    if (held) return holdLabel(env, deps, { order, method, offer, point, actor, code: 'restored_backup' });
    throw fail('order_not_shippable');
  }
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
    return labelNotSent(env, deps, { label, order, code, actor });
  }
  // Tentative notée hors base AVANT l'appel : sans registre, aucun achat.
  if (!(await ledgerWrite(env, order, label, now))) return labelNotSent(env, deps, { label, order, code: 'ledger_unavailable', actor });
  return submitLabel(env, deps, { label, order, body, actor });
}
// Rien n'a été envoyé à Boxtal : bordereau en échec sûr, un nouveau peut être demandé.
async function labelNotSent(env, deps, { label, order, code, actor }) {
  const { db } = env;
  const now = deps.now();
  await batch(db, [labelSet(db, label.id, { state: 'failed', error_code: code, error_field: null }, `state = 'requesting'`, now), shipmentFreed(db, label.order_id, now),
    audit(db, now, actor, 'label_failed', orderName(order), code)]);
  return { result: 'failed', label: labelView(await labelById(db, label.id), { boxtalReady: true }) };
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
// « exists » avec la référence Boxtal (vérifiée par une lecture chez Boxtal), ou « absent ». La
// décision lève aussi la retenue de restauration de la commande (même lot) et met à jour le registre
// hors base : le fondateur a cherché la commande dans Boxtal.
export async function decideLabel(env, deps, { orderId = null, labelId = null, decision, boxtalRef = null, actor = 'fondateur' }) {
  const { db } = env;
  const label = await labelFor(db, { orderId, labelId, state: 'uncertain' });
  if (!label) throw fail('label_not_uncertain');
  const order = await orderOf(db, label);
  const target = order ? orderName(order) : label.external_id;
  const now = deps.now();
  const release = (when, at, value) => (label.order_id ? [sql(db, `UPDATE shipping_restore_holds SET state = 'cleared', decision = ?, decided_at = ?, actor = ?
    WHERE order_id = ? AND state = 'pending' AND ${when.sql}`, value, at, actor, label.order_id, ...when.binds)] : []);
  const settle = async () => {
    if (order) await ledgerWrite(env, order, label, now); // échec : la demande suivante redemandera une décision
    return labelView(await labelById(db, label.id), { boxtalReady: true });
  };
  if (decision === 'absent') {
    const { applied } = await transition(env, deps, { label, set: { state: 'failed', error_code: 'founder_absent', decided_at: now }, guard: `state = 'uncertain'`,
      after: (when, at) => [...(label.order_id ? [shipmentFreed(db, label.order_id, at)] : []), ...release(when, at, 'absent'),
        auditIf(db, when, at, actor, 'label_decided', target, 'absent')] });
    if (!applied) throw fail('label_not_uncertain');
    return settle();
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
    after: (when, at) => [...(label.order_id ? [shipmentBought(db, label.order_id, found.id, at)] : []), ...release(when, at, 'exists'),
      auditIf(db, when, at, actor, 'label_decided', target, `exists ${found.id}`)] });
    if (!applied) throw fail('label_not_uncertain');
  } catch (error) {
    if (error.dbCode === 'unique_failed') throw fail('invalid_request', { field: 'boxtal_ref' });
    throw error;
  }
  return settle();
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
export const SUBSCRIPTION_QUARANTINE = 600; // 10 min : une tentative d'issue inconnue n'est jamais reprise avant, ni sans confirmation
const SUBSCRIPTION_PROBLEMS = ['suspended', 'secret_changed', 'duplicate', 'uncertain', 'in_progress', 'failed'];
const SUBSCRIPTION_ERRORS = { suspended: 'subscription_suspended', secret_changed: 'subscription_secret_changed', duplicate: 'subscription_duplicate',
  uncertain: 'subscription_uncertain', in_progress: 'subscription_in_progress', failed: 'service_unavailable', auth: 'boxtal_auth' };

// Abonnements aux webhooks (STUDIO, Face ID), coordonnés en base : au plus un abonnement ACTIF par
// application (empreinte de la clé), type d'événement et adresse de rappel, même avec deux appareils,
// des réponses perdues ou une invocation ralentie (BX2-R2). Protocole :
// 1. Liste de Boxtal lue ; un abonnement présent (actif, suspendu, en double) y fait foi.
// 2. Pour un type absent, bail pris en base (une seule instance). Le bail court depuis le DÉBUT de
//    l'invocation : une invocation ralentie en a moins, jamais plus.
// 3. Liste relue après le bail (création faite entre-temps par une autre instance : vue).
// 4. Juste avant l'appel, la tentative est enregistrée par une écriture conditionnelle : propriétaire
//    du bail, bail encore valable à l'heure LUE À CET INSTANT, aucune autre tentative. Écriture sans
//    effet (bail expiré, repris par un autre appareil) : aucun appel. Le résultat n'est écrit que sur
//    CETTE tentative ; une ligne reprise entre-temps est relue, jamais un faux succès.
// 5. Tentative en cours ou d'issue inconnue (réponse perdue, Worker arrêté) : jamais reprise
//    automatiquement, même bail expiré, et sans supposer que la liste de Boxtal est à jour ni qu'il
//    existe une clé d'idempotence. Elle est rapprochée par la liste de Boxtal (abonnement apparu :
//    adopté) ; sinon, après la quarantaine, par ta confirmation explicite (Face ID) qu'aucun abonnement
//    n'existe dans Boxtal, journalisée. Suspendu, en double, ou secret du Worker changé : échec
//    explicite, jamais un faux « actif » ni un abonnement de plus. Seule l'empreinte du secret est gardée.
export async function ensureSubscriptions(env, deps, { callbackUrl, actor = 'fondateur', confirmAbsent = [] }) {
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
  const now = deps.now(); // début de l'invocation : le bail court depuis cet instant
  const token = uuid();
  const changed = (result) => (result?.[0]?.meta?.changes ?? 0) > 0;
  // Ligne observée dans la liste de Boxtal (abonnement présent : actif, suspendu, en double) : la liste
  // fait foi, même pendant le bail ou la tentative d'une autre instance (aucune création n'en découle) ;
  // bail et tentative sont levés. Empreinte du secret et preuve par webhook gardées si c'est le même
  // abonnement (ou si la ligne n'en connaissait aucun : réponse de création perdue), effacées sinon.
  const same = 'boxtal_subscriptions.boxtal_id IS excluded.boxtal_id OR boxtal_subscriptions.boxtal_id IS NULL';
  const observe = (type, state, id, secret = null, code = null) => sql(db, `INSERT INTO boxtal_subscriptions (app_fp, event_type, callback_url, state, boxtal_id, secret_fp, error_code, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (app_fp, event_type, callback_url) DO UPDATE SET state = excluded.state, boxtal_id = excluded.boxtal_id,
      secret_fp = CASE WHEN ${same} THEN COALESCE(boxtal_subscriptions.secret_fp, excluded.secret_fp) ELSE excluded.secret_fp END,
      verified_at = CASE WHEN ${same} THEN boxtal_subscriptions.verified_at ELSE NULL END,
      error_code = excluded.error_code, updated_at = excluded.updated_at, lease_owner = NULL, lease_until = NULL, attempt_id = NULL, attempt_at = NULL`,
  app, type, callbackUrl, state, id, secret, code, deps.now());
  const problems = [];
  const confirmed = [];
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
    const row = known[type];
    if (row && (row.attempt_id || row.state === 'uncertain')) {
      // Tentative en cours ou d'issue inconnue, absente de la liste : jamais reprise automatiquement.
      const since = row.attempt_at ?? row.updated_at ?? 0;
      const fresh = deps.now();
      if (fresh - since < SUBSCRIPTION_QUARANTINE) {
        problems.push({ event: type, code: 'in_progress' });
        continue;
      }
      if (!confirmAbsent.includes(type)) {
        problems.push({ event: type, code: 'uncertain', confirmable: true });
        continue;
      }
      // Quarantaine passée, liste relue sans lui, absence confirmée par le fondateur (Face ID) : la
      // tentative est close (journalisée), puis une nouvelle peut suivre le protocole normal.
      const closed = await batch(db, [sql(db, `UPDATE boxtal_subscriptions SET state = 'failed', error_code = 'founder_absent', attempt_id = NULL, attempt_at = NULL,
        lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE app_fp = ? AND event_type = ? AND callback_url = ? AND attempt_id IS ? AND state = ? AND updated_at = ?`,
      fresh, app, type, callbackUrl, row.attempt_id ?? null, row.state, row.updated_at),
      audit(db, fresh, actor, 'boxtal_subscription_absent', type, 'confirmé absent après quarantaine')]);
      if (!changed(closed)) {
        problems.push({ event: type, code: 'in_progress' });
        continue;
      }
      confirmed.push(type);
    }
    const claim = await one(db, `INSERT INTO boxtal_subscriptions (app_fp, event_type, callback_url, state, lease_owner, lease_until, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?) ON CONFLICT (app_fp, event_type, callback_url) DO UPDATE SET lease_owner = excluded.lease_owner,
        lease_until = excluded.lease_until, updated_at = excluded.updated_at
      WHERE (boxtal_subscriptions.lease_until IS NULL OR boxtal_subscriptions.lease_until <= ?) AND boxtal_subscriptions.attempt_id IS NULL
        AND boxtal_subscriptions.state <> 'uncertain' RETURNING lease_owner`,
    app, type, callbackUrl, token, now + SUBSCRIPTION_LEASE, now, deps.now());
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
      // Tentative enregistrée AVANT l'appel, sous condition, avec l'heure de cet instant.
      const attempt = uuid();
      const at = deps.now();
      const started = await batch(db, [sql(db, `UPDATE boxtal_subscriptions SET state = 'pending', attempt_id = ?, attempt_at = ?, lease_until = ?, updated_at = ?
        WHERE app_fp = ? AND event_type = ? AND callback_url = ? AND lease_owner = ? AND lease_until > ? AND attempt_id IS NULL AND state <> 'uncertain'`,
      attempt, at, at + SUBSCRIPTION_LEASE, at, app, type, callbackUrl, token, at)]);
      if (!changed(started)) {
        // Bail expiré ou repris par une autre instance : cette invocation n'appelle pas Boxtal.
        problems.push({ event: type, code: 'in_progress' });
        continue;
      }
      const mine = `app_fp = ? AND event_type = ? AND callback_url = ? AND attempt_id = ?`;
      try {
        const sub = await deps.boxtal.subscribe({ eventType: type, callbackUrl, webhookSecret: env.BOXTAL_WEBHOOK_SECRET });
        created += 1;
        const id = shortRef(sub.id);
        // Nouvel abonnement, créé avec le secret actuel : empreinte connue, aucune preuve par webhook encore.
        const done = await batch(db, [sql(db, `UPDATE boxtal_subscriptions SET state = 'active', boxtal_id = ?, secret_fp = ?, verified_at = NULL, error_code = NULL,
          attempt_id = NULL, attempt_at = NULL, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE ${mine}`, id, fp, deps.now(), app, type, callbackUrl, attempt)]);
        if (!changed(done)) {
          // Ligne reprise entre-temps (abonnement observé par une autre instance) : relue, jamais un faux succès.
          const current = (await rows())[type];
          if (current?.state === 'active' && id && current.boxtal_id === id) {
            await batch(db, [sql(db, `UPDATE boxtal_subscriptions SET secret_fp = ? WHERE app_fp = ? AND event_type = ? AND callback_url = ? AND boxtal_id = ? AND secret_fp IS NULL`,
              fp, app, type, callbackUrl, id)]);
          } else problems.push({ event: type, code: 'duplicate' });
        }
      } catch (error) {
        const uncertain = !(error instanceof BoxtalError) || error.kind === 'uncertain';
        const code = uncertain ? 'uncertain' : error.kind === 'auth' ? 'auth' : 'failed';
        // Issue inconnue : la tentative reste enregistrée (rapprochement, jamais de reprise automatique).
        // Refus net : tentative close, rien n'a été créé. L'abonnement précédent de la ligne n'existe plus
        // chez Boxtal (relu absent) : son identité est effacée.
        await batch(db, [sql(db, `UPDATE boxtal_subscriptions SET state = ?, error_code = ?, boxtal_id = NULL, secret_fp = NULL, verified_at = NULL,
          ${uncertain ? '' : 'attempt_id = NULL, attempt_at = NULL, '}lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE ${mine}`,
        uncertain ? 'uncertain' : 'failed', code, deps.now(), app, type, callbackUrl, attempt)]);
        problems.push({ event: type, code });
      }
    }
  }
  const final = await rows();
  const events = EVENT_TYPES.filter((type) => final[type]?.state === 'active' && !problems.some((x) => x.event === type));
  await batch(db, [audit(db, deps.now(), actor, 'boxtal_subscriptions', callbackUrl.replace(/^https:\/\//, ''),
    `${created} créé(s)${confirmed.length ? ` ; absence confirmée : ${confirmed.join(', ')}` : ''}${problems.length ? ` ; ${problems.map((x) => `${x.event}:${x.code}`).join(', ')}` : ''}`)]);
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
    count: offers.length, rejected: offers.rejected ?? 0, offer_codes: { relay: settings.boxtal_offer_relay, home: settings.boxtal_offer_home },
    // Clés utilisées par le devis v1 : « v1 » dédiées, ou « v3 » (réutilisation non démontrée).
    quote_keys: deps.boxtal.quoteKeys === 'v1' ? 'v1' : 'v3' };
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
    const why = { production_refused: 'Refusé en production (Sandbox uniquement dans cette version)',
      environment_refused: env.ENVIRONMENT === 'undeclared' ? 'Refusé : ENVIRONMENT non déclaré dans la configuration (refus par défaut)' : 'Refusé dans cet environnement (Sandbox réservé au TEST)',
      off: status.keys ? 'Clés Sandbox saisies ; Boxtal coupé dans Expéditions' : 'Boxtal non activé (Sandbox à configurer)',
      keys_missing: 'Clés Boxtal Sandbox à saisir' }[status.reason] ?? 'Non configuré';
    return { name: 'Expéditions Boxtal', state: ['production_refused', 'environment_refused'].includes(status.reason) ? 'alert' : 'todo', detail: why };
  }
  const attention = (await one(env.db, `SELECT COUNT(*) AS n FROM shipping_labels WHERE state IN ('uncertain', 'cancel_requested')`)).n;
  // Commandes restaurées encore à expédier, sans bordereau « à vérifier » posé : à rapprocher. Les
  // commandes déjà expédiées à la main, remises ou retournées restent retenues, sans alerte.
  const held = (await one(env.db, `SELECT COUNT(*) AS n FROM shipping_restore_holds h JOIN orders o ON o.id = h.order_id
    WHERE h.state = 'pending' AND o.status IN ('paid', 'partially_refunded')
      AND NOT EXISTS (SELECT 1 FROM shipping_labels l WHERE l.order_id = o.id AND l.state IN ('requesting', 'uncertain', 'created', 'cancel_requested'))
      AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.kind IN ('shipped', 'delivered', 'returned'))`)).n;
  const relayError = settings.relay_last_error ? settings.relay_last_error.split(':')[0] : null;
  const noLedger = !ledgerOf(env) && ledgerRequired(env);
  const parts = ['Sandbox actif (bordereaux fictifs)'];
  if (noLedger) parts.push('registre hors base absent (liaison KV BACKUPS) : aucun bordereau possible');
  if (attention) parts.push(`${attention} bordereau(x) à vérifier`);
  if (held) parts.push(`${held} commande(s) restaurée(s) à rapprocher avec Boxtal avant tout bordereau`);
  if (relayError) parts.push(`dernière recherche de points relais en échec (${relayError})`);
  if (!env.BOXTAL_WEBHOOK_SECRET) parts.push('secret du webhook à saisir (suivi par relève seulement)');
  const items = callbackUrl ? (await subscriptionState(env, callbackUrl)).items : [];
  const subs = items.filter((i) => i.problem && i.state !== 'missing');
  const SUB_TEXTS = { suspended: 'suspendu chez Boxtal', secret_changed: 'secret du webhook changé depuis la création', duplicate: 'en double chez Boxtal',
    uncertain: 'création incertaine, à rapprocher (liste de Boxtal, puis ta confirmation)', failed: 'création refusée', pending: 'création en cours', auth: 'clés refusées' };
  const named = (i) => `abonnement ${i.event === 'DOCUMENT_CREATED' ? 'bordereaux' : 'suivi'}`;
  for (const i of subs) parts.push(`${named(i)} : ${SUB_TEXTS[i.problem] ?? i.problem}`);
  // Abonnement retrouvé chez Boxtal sans réponse de création : actif, mais son secret n'est prouvé
  // qu'au premier webhook signé reçu (information, pas une alerte).
  for (const i of items.filter((x) => x.state === 'active' && !x.problem && !x.secret_proven)) parts.push(`${named(i)} : secret à confirmer par le premier webhook`);
  return { name: 'Expéditions Boxtal', state: noLedger || attention || held || relayError || subs.length ? 'alert' : 'ok', detail: parts.join(' ; ') };
}
// ---------- restauration d'une sauvegarde ----------
// Une copie ne connaît pas les bordereaux achetés chez Boxtal APRÈS elle, y compris pour une commande
// encore impayée dans la copie et payée ensuite (le paiement rejoué par Stripe la rend expédiable).
// Barrière durable (BX2-R1) : à la restauration, TOUTES les commandes de la copie sont retenues
// (shipping_restore_holds, « pending »), quel que soit leur état et même si la copie est antérieure
// aux expéditions Boxtal (0012) ou à cette table (0014, créée ici avec la même définition). Aucun
// bordereau ne peut être acheté pour une commande retenue (requestLabel) : la demande pose un
// bordereau « à vérifier » (restored_backup), et seule ta décision sous Face ID, après recherche dans
// Boxtal, lève la retenue (« il existe » avec la référence relue chez Boxtal, ou « aucun envoi »),
// décision journalisée. Une nouvelle restauration remet en attente toutes les commandes de sa copie.
// Les commandes encore expédiables reçoivent ce bordereau « à vérifier » dès la restauration, pour
// être visibles tout de suite. Commandes, paiements, stock, historique et accès sont conservés ;
// Stripe rapproche les paiements normalement. Copie sans commande : rien n'est écrit, la base
// restaurée reste identique à la copie.
export const RESTORE_HOLDS_TABLE = `CREATE TABLE IF NOT EXISTS shipping_restore_holds (
  order_id TEXT PRIMARY KEY,
  restored_at INTEGER NOT NULL,
  backup_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'cleared')),
  decision TEXT CHECK (decision IN ('absent', 'exists')),
  decided_at INTEGER,
  actor TEXT
)`;
export async function restoreShippingBarrier(db, now, { backupAt = null } = {}) {
  const tables = new Set(((await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all()).results ?? []).map((r) => r.name));
  if (!tables.has('orders')) return { held: 0, labels: 0 };
  const held = Object.values(await db.prepare('SELECT COUNT(*) AS n FROM orders').first())[0];
  if (!held) return { held: 0, labels: 0 };
  const statements = [];
  if (!tables.has('shipping_restore_holds')) statements.push(db.prepare(RESTORE_HOLDS_TABLE));
  statements.push(db.prepare(`INSERT INTO shipping_restore_holds (order_id, restored_at, backup_at, state)
    SELECT id, ?, ?, 'pending' FROM orders WHERE true
    ON CONFLICT (order_id) DO UPDATE SET restored_at = excluded.restored_at, backup_at = excluded.backup_at, state = 'pending',
      decision = NULL, decided_at = NULL, actor = NULL`).bind(now, backupAt));
  let labels = 0;
  if (['shipping_labels', 'order_contacts', 'order_events', 'settings'].every((t) => tables.has(t))) {
    const home = (await db.prepare(`SELECT value FROM settings WHERE key = 'boxtal_offer_home'`).first())?.value ?? null;
    const rows = (await db.prepare(`SELECT o.id, o.number, o.reference, o.shipping_method, o.relay_id FROM orders o
      WHERE o.status IN ('paid', 'partially_refunded') AND o.shipping_method IN ('relay', 'home')
        AND EXISTS (SELECT 1 FROM order_contacts c WHERE c.order_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM shipping_labels l WHERE l.order_id = o.id AND l.state IN ('requesting', 'uncertain', 'created', 'cancel_requested'))
        AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.kind IN ('shipped', 'delivered', 'returned'))`).all()).results ?? [];
    for (const o of rows) {
      const relay = o.shipping_method === 'relay' ? parseRelayId(o.relay_id) : null;
      const offer = relay ? relay.offer : home;
      if (!offer || (o.shipping_method === 'relay' && !relay)) continue; // jamais passée par Boxtal : la retenue suffit
      statements.push(restorePlaceholder(db, o, { method: o.shipping_method, offer, point: relay?.code ?? null }, now));
      labels += 1;
    }
  }
  await db.batch(statements);
  return { held, labels };
}
// Bordereau « à vérifier » d'une commande retenue après restauration : aucun achat, seulement la
// décision du fondateur (l'index unique interdit tout autre bordereau actif pour la commande).
function restorePlaceholder(db, order, { method, offer, point }, now, id = uuid()) {
  return db.prepare(`INSERT INTO shipping_labels (id, order_id, purpose, attempt, external_id, mode, method, offer, pickup_point, state, error_code, requested_at, updated_at)
    SELECT ?, ?, 'order', (SELECT COALESCE(MAX(attempt), 0) + 1 FROM shipping_labels WHERE order_id = ?), ?, 'sandbox', ?, ?, ?, 'uncertain', 'restored_backup', ?, ?`)
    .bind(id, order.id, order.id, `RESTAURATION-${order.number ? pad4(order.number) : order.reference}-${randomCode(6)}`, method, offer, point, now, now);
}

export const _test = { openingDays, splitName, trackingUrl, senderFrom, SETTING_KEYS };
