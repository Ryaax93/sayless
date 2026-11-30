// Expéditions Boxtal en Sandbox (28 novembre 2026) : points relais de la boutique, bordereaux fictifs
// depuis STUDIO sans double achat, réponses perdues, webhooks signés, suivi automatique, notifications,
// simulation des tarifs, garde anti-production, limites de l'offre gratuite. Boxtal est SIMULÉ
// (boxtal-sim.mjs) : aucune requête réelle, aucune donnée réelle, aucun achat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PII, emptyDatabase, migrate, parallel, startDatabases, stopDatabases } from './helpers.mjs';
import { STUDIO, studio } from './studio-helpers.mjs';
import { BX, QUOTE_XML, boxtalSim } from './boxtal-sim.mjs';
import { handleOps, runScheduled } from '../../backend/src/routes.mjs';
import { BoxtalError, boxtalSignature, boxtalStatus, classify, createBoxtal, parseQuote, verifyBoxtalSignature } from '../../backend/src/boxtal.mjs';
import { normalizePhone, parseRelayId, pointFromBoxtal, POINT_TTL, REQUEST_STALE } from '../../backend/src/shipping.mjs';
import { DISCORD_ROUTES, discordRoute } from '../../backend/src/notify.mjs';
import { createBudget, meteredDb } from '../../backend/src/budget.mjs';
import { dumpDatabase } from '../../backend/src/backup.mjs';

before(startDatabases);
after(stopDatabases);

const SENDER = { first_name: 'Expéditeur', last_name: 'Test', company: 'SAYLESS', email: 'expediteur.test@example.com', phone: '06 00 00 00 01',
  street: '10 rue de l’Essai', postcode: '75011', city: 'Paris' };
const CUSTOMER = { ...PII, name: 'Cliente Fictive', email: 'cliente.fictive@example.com', phone: '+33600000002',
  address: { line1: '5 rue Imaginaire', line2: 'Bâtiment B', postal_code: '75012', city: 'Paris', country: 'FR' } };

async function sandbox({ stocks = { 'TEST-M': 4 }, mode = 'sandbox', sender = true, keys = true } = {}) {
  const b = await studio(stocks);
  if (keys) Object.assign(b.env, BX);
  b.sim = boxtalSim(b.clock);
  delete b.deps.relays; // fournisseur réel (Boxtal Sandbox simulé) au lieu des relais simulés historiques
  b.deps.transport = b.sim.transport;
  const { auth } = await b.enroll();
  b.auth = auth;
  b.clock.t += 400;
  b.sensitive = async (method, path, body) => {
    await b.stepUp(auth);
    return b.call(method, path, body);
  };
  if (mode === 'sandbox') await b.real.prepare(`UPDATE settings SET value = 'sandbox' WHERE key = 'boxtal_mode'`).run();
  if (sender) {
    const r = await b.sensitive('POST', '/api/admin/shipping/settings', { sender: SENDER });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  b.orderOf = async (sid) => (await b.real.prepare('SELECT id FROM orders WHERE stripe_session_id = ?').bind(sid).first()).id;
  b.relayOrder = async (ip = '10.70.0.1') => {
    const points = await b.api('GET', '/api/relay-points?postcode=75011', { ip });
    assert.equal(points.status, 200, JSON.stringify(points.body));
    const res = await b.buy('TEST-M', ip, { shipping: 'relay', relay_id: points.body.points[0].id, customer: CUSTOMER });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return b.orderOf(res.sid);
  };
  b.homeOrder = async (ip = '10.71.0.1') => {
    const res = await b.buy('TEST-M', ip, { shipping: 'home', customer: CUSTOMER });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return b.orderOf(res.sid);
  };
  b.label = async (id) => b.real.prepare('SELECT * FROM shipping_labels WHERE order_id = ? ORDER BY attempt DESC LIMIT 1').bind(id).first();
  b.hook = async (body, { secret = BX.BOXTAL_WEBHOOK_SECRET, signature, raw } = {}) => {
    const text = raw ?? JSON.stringify(body);
    const sig = signature === undefined ? await boxtalSignature(text, secret) : signature;
    const headers = { 'Content-Type': 'application/json' };
    if (sig !== null) headers['x-bxt-signature'] = sig;
    const res = await handleOps(new Request(`${STUDIO}/webhooks/boxtal`, { method: 'POST', body: text, headers }), b.env, { deps: b.deps });
    return { status: res.status, body: await res.json() };
  };
  b.tracked = (label, status, n = 1) => ({ id: `evt-${label.boxtal_id}-${status}-${n}`, type: 'TRACKING_CHANGED', shippingOrderId: label.boxtal_id,
    shipmentExternalId: label.external_id, payload: { trackings: [b.sim.advance(label.boxtal_id, status)] } });
  return b;
}
const purchases = (b) => b.sim.requests.filter((r) => r.method === 'POST' && r.path === '/shipping/v3.1/shipping-order').length;

test('B01 garde anti-production : Sandbox seul joignable, coupé par défaut, refusé en production ; clés absentes = non configuré', async () => {
  assert.deepEqual(boxtalStatus({ ...BX, ENVIRONMENT: 'production' }, { boxtal_mode: 'sandbox' }).reason, 'production_refused');
  assert.equal(boxtalStatus(BX, { boxtal_mode: 'off' }).ready, false);
  assert.equal(boxtalStatus({}, { boxtal_mode: 'sandbox' }).reason, 'keys_missing');
  assert.equal(createBoxtal({}), null, 'aucun client sans clés');
  const b = await sandbox({ mode: 'off', sender: false });
  // Coupé par défaut (migration 0012) : la boutique refuse le relais, sans appel à Boxtal.
  assert.equal((await b.api('GET', '/api/relay-points?postcode=75011')).body.error, 'relay_unavailable');
  assert.equal(b.sim.requests.length, 0);
  // Mode Sandbox impossible en production, même avec des clés et Face ID.
  b.env.ENVIRONMENT = 'production';
  const refused = await b.sensitive('POST', '/api/admin/shipping/settings', { mode: 'sandbox' });
  assert.deepEqual([refused.status, refused.body.reason], [503, 'production_refused']);
  b.env.ENVIRONMENT = 'test';
  b.clock.t += 400; // confirmation Face ID précédente expirée
  assert.equal((await b.call('POST', '/api/admin/shipping/settings', { mode: 'sandbox' })).body.error, 'stepup_required');
  assert.equal((await b.sensitive('POST', '/api/admin/shipping/settings', { mode: 'sandbox' })).status, 200);
  assert.equal((await b.api('GET', '/api/relay-points?postcode=75011')).status, 200);
  // Chaque appel est parti vers le Sandbox, jamais vers une adresse de production.
  assert.ok(b.sim.hosts.length > 0 && b.sim.hosts.every((h) => ['api.boxtal.build', 'test.envoimoinscher.com'].includes(h)), b.sim.hosts.join(','));
  const health = (await b.call('GET', '/health')).body;
  assert.equal(health.shipping, 'boxtal-sandbox');
});

test('B02 points relais : forme du contrat, position, horaires et distance ; hors zone et indisponible écartés ; recherche gardée 6 h', async () => {
  const b = await sandbox({ sender: false });
  const r = await b.api('GET', '/api/relay-points?postcode=75011');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.points.map((p) => p.id), ['bx.CHRP-Chrono2ShopDirect.TEST01', 'bx.CHRP-Chrono2ShopDirect.TEST02'], 'Corse et point indisponible écartés');
  const [p1, p2] = r.body.points;
  assert.deepEqual(p1.address, { line1: '1 RUE DU TEST', line2: null, postcode: '75011', city: 'PARIS', country: 'FR' });
  assert.deepEqual([p1.name, p1.network, p1.postcode, p1.city], ['RELAIS TEST UN', 'Chronopost', '75011', 'PARIS']);
  assert.deepEqual(p1.position, { lat: 48.8566, lng: 2.3781 });
  assert.deepEqual(p1.opening_days, [{ day: 'MONDAY', periods: [{ open: '10:00', close: '19:00' }] }, { day: 'SUNDAY', periods: [] }]);
  assert.equal(typeof p1.distance_m, 'number');
  assert.equal(p2.opening_days, undefined, 'horaires inconnus : absents, jamais « fermé »');
  const call = b.sim.requests.at(-1);
  assert.deepEqual([call.path, call.query.shippingOfferCode, call.query.operationType, call.query.postalCode, call.query.countryIsoCode],
    ['/shipping/v3.2/parcel-point-by-shipping-offer', 'CHRP-Chrono2ShopDirect', 'ARRIVAL', '75011', 'FR']);
  const calls = b.sim.requests.length;
  await b.api('GET', '/api/relay-points?postcode=75011');
  assert.equal(b.sim.requests.length, calls, 'deuxième recherche servie par le cache, sans appel');
  b.clock.t += 6 * 3600;
  await b.api('GET', '/api/relay-points?postcode=75011');
  assert.equal(b.sim.requests.length, calls + 1, 'au-delà de 6 h : nouvelle recherche');
  // Refus de destination identiques au devis, avant tout appel.
  assert.equal((await b.api('GET', '/api/relay-points?postcode=20000')).body.error, 'destination_not_supported');
  assert.equal(b.sim.requests.length, calls + 1);
  assert.ok(Number(await b.count(`SELECT value FROM settings WHERE key = 'relay_last_ok_at'`)) > 0);
});

test('B03 devis et paiement : point Boxtal revérifié (moins de 24 h), commande figée sans changement de forme ; Boxtal en panne = dernière liste, puis relais désactivé', async () => {
  const b = await sandbox({ sender: false });
  const points = (await b.api('GET', '/api/relay-points?postcode=75011')).body.points;
  const q = await b.quote([{ sku: 'TEST-M', quantity: 1 }], { shipping: 'relay', relay_id: points[0].id });
  assert.equal(q.status, 200);
  assert.deepEqual(q.body.relay, { id: points[0].id, label: 'RELAIS TEST UN', network: 'Chronopost', postcode: '75011', city: 'PARIS', address: points[0].address });
  assert.equal((await b.quote([{ sku: 'TEST-M', quantity: 1 }], { shipping: 'relay', relay_id: 'bx.CHRP-Chrono2ShopDirect.INCONNU' })).body.error, 'invalid_relay');
  assert.equal((await b.quote([{ sku: 'TEST-M', quantity: 1 }], { shipping: 'relay', relay_id: 'TEST-RELAY-1' })).body.error, 'invalid_relay');
  const res = await b.buy('TEST-M', '10.72.0.1', { shipping: 'relay', relay_id: points[0].id, customer: CUSTOMER });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(await b.count('SELECT relay_snapshot FROM orders')), { id: points[0].id, name: 'RELAIS TEST UN', network: 'Chronopost', address: points[0].address });
  // Panne Boxtal : la liste de moins de 24 h reste servie ; au-delà, relais désactivé (jamais de bascule seule vers le domicile).
  b.clock.t += 7 * 3600;
  b.sim.down = true;
  const stale = await b.api('GET', '/api/relay-points?postcode=75011');
  assert.deepEqual(stale.body.points.map((p) => p.id), points.map((p) => p.id));
  assert.match(await b.count(`SELECT value FROM settings WHERE key = 'relay_last_error'`), /^transient/);
  b.clock.t += POINT_TTL;
  assert.equal((await b.api('GET', '/api/relay-points?postcode=75011')).body.error, 'relay_unavailable');
  assert.equal((await b.quote([{ sku: 'TEST-M', quantity: 1 }], { shipping: 'relay', relay_id: points[0].id })).body.error, 'invalid_relay', 'point vu il y a plus de 24 h');
});

test('B04 bordereau Sandbox depuis STUDIO : Face ID, demande exacte à Boxtal, une seule écriture, notifications sans donnée client', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  b.clock.t += 400; // confirmation Face ID précédente expirée
  assert.equal((await b.call('POST', `/api/admin/orders/${id}/label`, {})).body.error, 'stepup_required');
  const before = (await b.call('GET', `/api/admin/orders/${id}`)).body;
  assert.equal(before.shipping.can_create, true);
  assert.deepEqual(before.shipping.offer, { code: 'CHRP-Chrono2ShopDirect', carrier: 'Chronopost' });
  const r = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result, 'created');
  const lb = r.body.order.shipping.label;
  assert.deepEqual([lb.state, lb.mode, lb.carrier, lb.price_ht_cents, lb.price_ttc_cents], ['created', 'sandbox', 'Chronopost', 450, 540]);
  assert.match(lb.external_id, /^SAYLESS-0001-[0-9A-Z]{4}$/);
  assert.equal(purchases(b), 1);
  const sent = b.sim.requests.find((x) => x.method === 'POST').body;
  assert.equal(sent.shippingOfferCode, 'CHRP-Chrono2ShopDirect');
  assert.equal(sent.labelType, 'PDF_A4');
  assert.equal(sent.shipment.pickupPointCode, 'TEST01');
  assert.equal(sent.shipment.externalId, lb.external_id);
  assert.deepEqual(sent.shipment.toAddress.contact, { firstName: 'Cliente', lastName: 'Fictive', email: CUSTOMER.email, phone: CUSTOMER.phone });
  assert.deepEqual(sent.shipment.toAddress.location, { street: '1 RUE DU TEST', postalCode: '75011', city: 'PARIS', countryIsoCode: 'FR' }, 'relais : adresse du point');
  assert.deepEqual(sent.shipment.fromAddress.contact, { firstName: 'Expéditeur', lastName: 'Test', email: SENDER.email, phone: '+33600000001', company: 'SAYLESS' });
  assert.deepEqual(sent.shipment.packages, [{ type: 'PARCEL', weight: 1, length: 35, width: 28, height: 6, value: { value: 75, currency: 'EUR' },
    content: { id: 'content:v1:40110', description: 'Vêtement' } }]);
  // Notification « créé » sur le salon expéditions ; aucune donnée de client nulle part.
  assert.equal(discordRoute('label_created'), 'expeditions');
  const notes = await b.rows(`SELECT kind, title, body FROM notifications WHERE kind LIKE 'label_%'`);
  assert.deepEqual(notes.map((n) => n.kind), ['label_created']);
  const stored = JSON.stringify([notes, await b.rows('SELECT * FROM shipping_labels'), await b.rows(`SELECT * FROM audit_log WHERE action LIKE 'label%'`),
    await b.rows(`SELECT payload FROM outbox WHERE channel <> 'email'`), await b.rows('SELECT value FROM settings')]);
  for (const secret of [CUSTOMER.name, 'Cliente', CUSTOMER.email, CUSTOMER.phone, SENDER.email, '10 rue de l’Essai', BX.BOXTAL_SANDBOX_SECRET_KEY]) {
    assert.equal(stored.includes(secret), false, `donnée absente : ${secret}`);
  }
  assert.equal(await b.count(`SELECT label_status FROM shipments WHERE order_id = ?`, id), 'bought');
  // Un second appui ne rachète rien.
  const again = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.deepEqual([again.body.result, purchases(b)], ['already_created', 1]);
});

test('B05 double appui et deux appareils en même temps : un seul achat chez Boxtal', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  let release;
  b.sim.beforeCreate = () => new Promise((resolve) => { release = resolve; setTimeout(resolve, 50); });
  await b.stepUp(b.auth);
  const results = await parallel(4, () => b.call('POST', `/api/admin/orders/${id}/label`, {}));
  release?.();
  assert.equal(purchases(b), 1, 'quatre demandes simultanées, un seul achat');
  assert.deepEqual(results.map((x) => x.body.result).sort(), ['created', 'in_progress', 'in_progress', 'in_progress']);
  assert.equal(await b.count(`SELECT COUNT(*) FROM shipping_labels WHERE order_id = ?`, id), 1);
});

test('B06 réponse perdue après création chez Boxtal : « à vérifier », jamais racheté ; le webhook la retrouve', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  b.sim.loseCreate = true;
  const r = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.deepEqual([r.body.result, r.body.order.shipping.label.state, r.body.order.shipping.label.actions.decide], ['uncertain', 'uncertain', true]);
  assert.equal(r.body.order.shipping.can_create, false, 'aucun nouveau bordereau tant que l’issue est inconnue');
  b.sim.loseCreate = false;
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${id}/label`, {})).body.result, 'in_progress');
  for (let minute = 0; minute < 15; minute += 1) {
    b.clock.t += 60;
    await runScheduled(b.env, { deps: b.deps });
  }
  assert.equal(purchases(b), 1, 'ni STUDIO ni les tâches planifiées ne rachètent');
  assert.equal(await b.count(`SELECT level FROM notifications WHERE kind = 'label_uncertain'`), 'critical');
  assert.equal(discordRoute('label_uncertain'), 'alertes');
  // Boxtal envoie le bordereau (DOCUMENT_CREATED) avec notre identifiant externe : rapproché sans second achat.
  const pending = await b.label(id);
  const [order] = [...b.sim.orders.values()];
  const w = await b.hook({ id: 'evt-doc-1', type: 'DOCUMENT_CREATED', shippingOrderId: order.id, shipmentExternalId: pending.external_id,
    payload: { documents: [{ type: 'LABEL', format: 'PDF_A4', url: 'https://document.boxtal.build/x.pdf' }] } });
  assert.deepEqual([w.status, w.body.result], [200, 'recovered']);
  const lb = await b.label(id);
  assert.deepEqual([lb.state, lb.boxtal_id, Boolean(lb.documents_at)], ['created', order.id, true]);
  assert.equal(purchases(b), 1);
  assert.deepEqual((await b.rows(`SELECT kind FROM notifications WHERE kind LIKE 'label_%' ORDER BY id`)).map((n) => n.kind), ['label_uncertain', 'label_recovered', 'label_ready']);
});

test('B07 réponse perdue sans création : décision du fondateur sous Face ID (« absent » ou référence vérifiée chez Boxtal)', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  b.sim.fail('POST', '/shipping/v3.1/shipping-order', 'network'); // rien n'arrive chez Boxtal
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${id}/label`, {})).body.result, 'uncertain');
  b.clock.t += 400; // confirmation Face ID précédente expirée
  assert.equal((await b.call('POST', `/api/admin/orders/${id}/label-decision`, { decision: 'absent' })).body.error, 'stepup_required');
  const absent = await b.sensitive('POST', `/api/admin/orders/${id}/label-decision`, { decision: 'absent' });
  assert.deepEqual([absent.body.order.shipping.label.state, absent.body.order.shipping.can_create], ['failed', true]);
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${id}/label-decision`, { decision: 'absent' })).body.error, 'label_not_uncertain');
  const second = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.deepEqual([second.body.result, second.body.order.shipping.label.attempt, purchases(b), b.sim.purchases], ['created', 2, 2, 1],
    'deux demandes envoyées, la première jamais arrivée : une seule commande d’expédition chez Boxtal');
  // Autre commande : la demande est arrivée mais la réponse s'est perdue ; le fondateur retrouve la référence dans Boxtal.
  const other = await b.relayOrder('10.73.0.1');
  b.sim.loseCreate = true;
  await b.sensitive('POST', `/api/admin/orders/${other}/label`, {});
  b.sim.loseCreate = false;
  const ref = [...b.sim.orders.values()].at(-1).id;
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${other}/label-decision`, { decision: 'exists', boxtal_ref: 'INCONNUE0' })).body.error, 'boxtal_ref_unknown');
  const exists = await b.sensitive('POST', `/api/admin/orders/${other}/label-decision`, { decision: 'exists', boxtal_ref: ref });
  assert.deepEqual([exists.body.order.shipping.label.state, exists.body.order.shipping.label.boxtal_id], ['created', ref]);
  assert.equal(b.sim.purchases, 2, 'trois demandes, deux commandes d’expédition du Sandbox, aucune en double');
});

test('B08 Worker arrêté pendant l’appel : bordereau « en cours » passé « à vérifier » après 2 min, jamais relancé', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  const order = await b.real.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first();
  await b.real.prepare(`INSERT INTO shipping_labels (id, order_id, attempt, external_id, mode, method, offer, pickup_point, state, requested_at, updated_at)
    VALUES ('lbl-arrete', ?, 1, 'SAYLESS-0001-ARRT', 'sandbox', 'relay', 'CHRP-Chrono2ShopDirect', 'TEST01', 'requesting', ?, ?)`).bind(id, b.clock.now(), b.clock.now()).run();
  b.clock.t += 60;
  await runScheduled(b.env, { deps: b.deps });
  assert.equal((await b.label(id)).state, 'requesting', 'moins de 2 min : encore en cours');
  b.clock.t += REQUEST_STALE;
  await runScheduled(b.env, { deps: b.deps });
  assert.deepEqual([(await b.label(id)).state, (await b.label(id)).error_code], ['uncertain', 'interrupted']);
  assert.equal(purchases(b), 0);
  assert.equal(order.status, 'paid');
});

test('B09 refus de Boxtal : données (422), clés (401), quota (429) ; rien d’acheté, nouvelle demande possible', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  b.sim.fail('POST', '/shipping/v3.1/shipping-order', () => new Response(JSON.stringify({ status: 422, errors: [{ code: 'RequestValidationException',
    parameters: [{ code: 'RequestValidationException', field: 'shipment.toAddress.contact.phone', value: `'${CUSTOMER.phone}' invalide` }] }] }), { status: 422 }));
  const rejected = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.equal(rejected.body.result, 'rejected');
  assert.deepEqual(rejected.body.order.shipping.label.error, { code: 'RequestValidationException', field: 'shipment.toAddress.contact.phone',
    text: 'Boxtal refuse la demande (champ « shipment.toAddress.contact.phone », code RequestValidationException).' });
  assert.equal(JSON.stringify(await b.rows('SELECT * FROM shipping_labels')).includes(CUSTOMER.phone), false, 'la valeur reprise par Boxtal n’est jamais gardée');
  b.sim.fail('POST', '/shipping/v3.1/shipping-order', () => new Response('{"status":401,"errors":[{"code":"UnauthorizedException"}]}', { status: 401 }));
  const auth = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.deepEqual([auth.body.result, auth.body.order.shipping.label.error.code], ['failed', 'auth']);
  assert.equal(await b.count(`SELECT level FROM notifications WHERE kind = 'boxtal_auth'`), 'critical');
  b.sim.fail('POST', '/shipping/v3.1/shipping-order', () => new Response('{}', { status: 429, headers: { 'Retry-After': '30' } }));
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${id}/label`, {})).body.order.shipping.label.error.code, 'rate_limited');
  const ok = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.deepEqual([ok.body.result, ok.body.order.shipping.label.attempt, purchases(b)], ['created', 4, 4]);
  assert.equal(b.sim.purchases, 1, 'une seule commande d’expédition créée chez Boxtal');
  // Classement des erreurs : lecture passagère, écriture incertaine.
  assert.equal(classify('GET', 503, null).kind, 'transient');
  assert.equal(classify('POST', 503, null).kind, 'uncertain');
  assert.equal(classify('DELETE', 409, null).kind, 'uncertain');
  assert.equal(classify('POST', 400, null).kind, 'rejected');
});

test('B10 webhook : signature HMAC du corps brut (hex, majuscules, préfixe, base64) ; faux, modifié ou absent refusé ; renvoi sans effet', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  const lb = await b.label(id);
  const body = b.tracked(lb, 'ANNOUNCED');
  const raw = JSON.stringify(body);
  const hex = await boxtalSignature(raw, BX.BOXTAL_WEBHOOK_SECRET);
  assert.equal(await verifyBoxtalSignature(raw, hex.toUpperCase(), BX.BOXTAL_WEBHOOK_SECRET), true);
  assert.equal(await verifyBoxtalSignature(raw, `sha256=${hex}`, BX.BOXTAL_WEBHOOK_SECRET), true);
  assert.equal(await verifyBoxtalSignature(raw, Buffer.from(hex, 'hex').toString('base64'), BX.BOXTAL_WEBHOOK_SECRET), true);
  assert.equal(await verifyBoxtalSignature(raw, hex.slice(0, 62), BX.BOXTAL_WEBHOOK_SECRET), false);
  assert.equal((await b.hook(body, { secret: 'un-autre-secret-de-webhook-0000' })).status, 401);
  assert.equal((await b.hook(body, { raw: raw.replace('ANNOUNCED', 'DELIVERED'), signature: hex })).status, 401, 'corps modifié');
  assert.equal((await b.hook(body, { signature: null })).status, 401);
  assert.equal(await b.count('SELECT COUNT(*) FROM boxtal_events'), 0, 'aucun événement non signé enregistré');
  const first = await b.hook(body);
  assert.deepEqual([first.status, first.body.result], [200, 'applied']);
  assert.deepEqual([(await b.hook(body)).body.duplicate, await b.count('SELECT COUNT(*) FROM boxtal_events')], [true, 1]);
  const unknown = await b.hook({ id: 'evt-inconnu', type: 'TRACKING_CHANGED', shippingOrderId: 'AUTRE0001', shipmentExternalId: 'SAYLESS-9999-ZZZZ', payload: { trackings: [] } });
  assert.deepEqual([unknown.status, unknown.body.result], [200, 'unknown_order'], 'commande inconnue : 2xx, sans effet (Boxtal ne renvoie pas)');
  delete b.env.BOXTAL_WEBHOOK_SECRET;
  assert.equal((await b.hook(body, { secret: 'x'.repeat(64) })).status, 503);
});

test('B11 suivi automatique par webhooks : étapes une fois, e-mail d’expédition avec lien, alertes expéditions, suivi client', async () => {
  const b = await sandbox();
  b.env.RESEND_API_KEY = 'fixture-seulement';
  b.env.EMAIL_FROM = 'SAYLESS <recette@example.com>';
  const mails = [];
  b.deps.senders = { email: async (payload, row) => { mails.push(row.dedupe); return { id: `email-${mails.length}` }; }, discord: async () => ({}) };
  const id = await b.relayOrder();
  await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  const lb = await b.label(id);
  for (const [n, status] of ['ANNOUNCED', 'SHIPPED', 'IN_TRANSIT', 'REACHED_DELIVERY_PICKUP_POINT', 'DELIVERED'].entries()) {
    assert.equal((await b.hook(b.tracked(lb, status, n))).status, 200);
  }
  const events = await b.rows(`SELECT kind, detail, actor FROM order_events WHERE order_id = ? AND kind IN ('shipped', 'delivered') ORDER BY id`, id);
  assert.deepEqual(events.map((e) => [e.kind, e.actor]), [['shipped', 'boxtal'], ['delivered', 'boxtal']]);
  const detail = JSON.parse(events[0].detail);
  assert.deepEqual([detail.carrier, detail.tracking, detail.url.startsWith('https://www.laposte.fr/')], ['Chronopost', `CR${lb.boxtal_id.slice(-8)}`, true]);
  assert.equal(await b.count(`SELECT tracking FROM shipments WHERE order_id = ?`, id), 'delivered');
  const kinds = (await b.rows(`SELECT kind FROM notifications WHERE kind LIKE 'parcel_%' ORDER BY id`)).map((n) => n.kind);
  assert.deepEqual(kinds, ['parcel_shipped', 'parcel_at_relay', 'parcel_picked_up']);
  assert.ok(kinds.every((k) => DISCORD_ROUTES.expeditions.includes(k)));
  // Un seul e-mail d'expédition au client, avec le numéro et le lien du transporteur.
  assert.equal(await b.count(`SELECT COUNT(*) FROM mail_intents WHERE kind = 'order_shipped'`), 1);
  const c = b.context();
  const { processMailIntents } = await import('../../backend/src/intents.mjs');
  await processMailIntents(c.ctx, c.deps, { limit: 3 });
  const row = await b.real.prepare(`SELECT payload FROM outbox WHERE dedupe = ?`).bind(`email:shipped:${id}`).first();
  const { openPayload } = await import('../../backend/src/security.mjs');
  const mail = await openPayload(b.env, row.payload, `outbox:email:shipped:${id}`);
  assert.match(mail.text, /Transporteur : Chronopost\nNuméro de suivi : CR\w+\nSuivre le colis : https:\/\/www\.laposte\.fr\//);
  // Renvoi du dernier événement : rien de nouveau.
  const replay = await b.hook({ ...b.tracked(lb, 'DELIVERED', 4), id: 'evt-delivered-bis' });
  assert.equal(replay.status, 200);
  assert.equal(await b.count(`SELECT COUNT(*) FROM order_events WHERE order_id = ? AND kind = 'delivered'`, id), 1);
  // Exception de transport : alerte, sans retour en arrière du statut.
  await b.hook({ ...b.tracked(lb, 'EXCEPTION', 9), id: 'evt-exception' });
  assert.equal(await b.count(`SELECT COUNT(*) FROM notifications WHERE kind = 'parcel_incident'`), 1);
  assert.equal(await b.count(`SELECT tracking FROM shipments WHERE order_id = ?`, id), 'delivered');
});

test('B12 relève de secours sans webhook : bordereau prêt puis suivi lus toutes les 10 min, dans les limites gratuites', async () => {
  const b = await sandbox({ stocks: { 'TEST-M': 6 } });
  b.sim.docsAfter = 1; // juste après la commande, Boxtal répond 422 (pas encore de bordereau)
  const ids = [];
  for (let i = 0; i < 5; i += 1) {
    const id = await b.relayOrder(`10.74.0.${i + 1}`);
    await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
    ids.push(id);
  }
  for (const order of b.sim.orders.values()) b.sim.advance(order.id, 'SHIPPED');
  let runs = 0;
  for (let minute = 0; minute < 60; minute += 1) {
    const now = b.clock.now();
    b.clock.t = now + 60;
    const report = await runScheduled(b.env, { deps: b.deps });
    assert.ok(report.budget.queries <= 50 && report.budget.external <= 50, JSON.stringify(report.budget));
    if (report.tracking !== undefined) runs += 1;
  }
  assert.ok(runs >= 5, `relèves passées : ${runs}`);
  for (const id of ids) {
    const lb = await b.label(id);
    assert.deepEqual([lb.tracking_status, Boolean(lb.documents_at)], ['SHIPPED', true], id);
  }
  assert.equal(await b.count(`SELECT COUNT(*) FROM order_events WHERE kind = 'shipped' AND actor = 'boxtal'`), 5);
  assert.equal(b.sim.requests.filter((r) => r.method === 'POST').length, 5, 'la relève ne fait que lire');
});

test('B13 annulation : avant dépôt seulement ; issue inconnue relue chez Boxtal ; un nouveau bordereau possible ensuite', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  b.clock.t += 400; // confirmation Face ID précédente expirée
  assert.equal((await b.call('POST', `/api/admin/orders/${id}/label-cancel`, {})).body.error, 'stepup_required');
  b.sim.fail('DELETE', '/shipping/v3.1/shipping-order/', 'network');
  const unsure = await b.sensitive('POST', `/api/admin/orders/${id}/label-cancel`, {});
  assert.deepEqual([unsure.body.result, unsure.body.order.shipping.label.state], ['uncertain', 'cancel_requested']);
  assert.equal(unsure.body.order.shipping.can_create, false);
  // Relève : Boxtal dit « non annulée » (la suppression n'est pas arrivée) → bordereau de nouveau actif.
  const refresh = await b.call('POST', `/api/admin/orders/${id}/label-refresh`, {});
  assert.equal(refresh.body.order.shipping.label.state, 'created');
  const done = await b.sensitive('POST', `/api/admin/orders/${id}/label-cancel`, {});
  assert.deepEqual([done.body.result, done.body.order.shipping.label.state, done.body.order.shipping.can_create], ['cancelled', 'cancelled', true]);
  assert.equal(await b.count(`SELECT label_status FROM shipments WHERE order_id = ?`, id), 'failed');
  const again = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.deepEqual([again.body.result, again.body.order.shipping.label.attempt], ['created', 2]);
  // Après dépôt : annulation refusée par STUDIO, sans appel.
  const lb = await b.label(id);
  await b.hook(b.tracked(lb, 'SHIPPED'));
  const deletes = b.sim.requests.filter((r) => r.method === 'DELETE').length;
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${id}/label-cancel`, {})).body.error, 'label_not_cancellable');
  assert.equal(b.sim.requests.filter((r) => r.method === 'DELETE').length, deletes);
});

test('B14 bordereau PDF : Face ID, lien Boxtal temporaire jamais stocké, consultation au journal', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  b.sim.docsAfter = 99;
  b.clock.t += 400; // confirmation Face ID précédente expirée
  assert.equal((await b.call('POST', `/api/admin/orders/${id}/label-document`, {})).body.error, 'stepup_required');
  assert.deepEqual((await b.sensitive('POST', `/api/admin/orders/${id}/label-document`, {})).body, { ready: false });
  b.sim.docsAfter = 0;
  const doc = await b.sensitive('POST', `/api/admin/orders/${id}/label-document`, {});
  assert.equal(doc.body.ready, true);
  assert.match(doc.body.url, /^https:\/\/document\.boxtal\.build\//);
  const dump = JSON.stringify(await dumpDatabase(b.real));
  assert.equal(dump.includes('document.boxtal.build'), false, 'lien du bordereau jamais écrit en base');
  assert.equal(await b.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'label_document'`), 1);
});

test('B15 simulation des tarifs : devis Sandbox v1 lu strictement, marge face à 4,90 € et 8,50 €', async () => {
  const offers = parseQuote(QUOTE_XML);
  assert.deepEqual(offers.map((o) => [o.code, o.ttc_cents, o.delivery]), [['CHRP-Chrono2ShopDirect', 540, 'PICKUP_POINT'], ['MONR-DomicileFrance', 780, 'HOME'],
    ['MONR-CpourToi', 456, 'PICKUP_POINT'], ['POFR-ColissimoAccess', 948, 'HOME']]);
  assert.equal(offers[2].service, 'C.pourToi® & relais', 'entités XML décodées');
  assert.throws(() => parseQuote('<?xml version="1.0"?><error><code>bad_zipcode</code><message>x</message></error>'), (e) => e instanceof BoxtalError && e.code === 'bad_zipcode');
  const b = await sandbox();
  const sim = await b.call('POST', '/api/admin/shipping/simulate', { postcode: '69002', city: 'Lyon' });
  assert.equal(sim.status, 200, JSON.stringify(sim.body));
  assert.deepEqual([sim.body.relay.code, sim.body.relay.customer_cents, sim.body.relay.margin_cents], ['CHRP-Chrono2ShopDirect', 490, -50]);
  assert.deepEqual([sim.body.home.code, sim.body.home.customer_cents, sim.body.home.margin_cents], ['MONR-DomicileFrance', 850, 70]);
  assert.equal(sim.body.cheapest.relay[0].code, 'MONR-CpourToi');
  const q = b.sim.requests.at(-1);
  assert.deepEqual([q.path, q.query['colis_1.poids'], q.query.code_contenu, q.query['expediteur.code_postal'], q.query['destinataire.code_postal'], q.query['destinataire.type']],
    ['/api/v1/cotation', '1', '40110', '75011', '69002', 'particulier']);
  assert.equal((await b.call('POST', '/api/admin/shipping/simulate', { postcode: '6900', city: 'Lyon' })).body.error, 'invalid_request');
});

test('B16 abonnements aux webhooks : créés une fois vers ce Worker avec le secret du serveur, jamais en double', async () => {
  const b = await sandbox();
  b.clock.t += 400; // confirmation Face ID précédente expirée
  assert.equal((await b.call('POST', '/api/admin/shipping/subscribe', {})).body.error, 'stepup_required');
  const r = await b.sensitive('POST', '/api/admin/shipping/subscribe', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.created, r.body.events], [2, ['DOCUMENT_CREATED', 'TRACKING_CHANGED']]);
  assert.deepEqual(b.sim.subscriptions.map((s) => [s.eventType, s.callbackUrl, s.secret === BX.BOXTAL_WEBHOOK_SECRET]),
    [['DOCUMENT_CREATED', `${STUDIO}/webhooks/boxtal`, true], ['TRACKING_CHANGED', `${STUDIO}/webhooks/boxtal`, true]]);
  assert.equal((await b.sensitive('POST', '/api/admin/shipping/subscribe', {})).body.created, 0, 'relance : rien de recréé');
  assert.deepEqual(r.body.overview.subscriptions.events, ['DOCUMENT_CREATED', 'TRACKING_CHANGED']);
  b.env.BOXTAL_WEBHOOK_SECRET = 'trop-court';
  assert.equal((await b.sensitive('POST', '/api/admin/shipping/subscribe', {})).body.error, 'shipping_not_ready');
});

test('B17 offre gratuite : webhook, recherche de relais et bordereau tiennent dans 50 requêtes D1 et 50 appels', async (t) => {
  const b = await sandbox();
  const id = await b.relayOrder();
  // Bordereau depuis STUDIO : invocation comptée (budget de handleAdmin).
  const r = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.equal(r.status, 200);
  const lb = await b.label(id);
  // Webhook compté : base mesurée requête par requête.
  const budget = createBudget();
  const env = { ...b.env, DB: meteredDb(b.env.DB, budget) };
  const body = b.tracked(lb, 'SHIPPED');
  const raw = JSON.stringify(body);
  const res = await handleOps(new Request(`${STUDIO}/webhooks/boxtal`, { method: 'POST', body: raw, headers: { 'x-bxt-signature': await boxtalSignature(raw, BX.BOXTAL_WEBHOOK_SECRET) } }), env, { deps: b.deps });
  assert.equal(res.status, 200);
  assert.ok(budget.used.queries <= 25, `webhook : ${budget.used.queries} requêtes D1`);
  t.diagnostic(`webhook TRACKING_CHANGED (expédié, e-mail, alertes) : ${budget.used.queries} requêtes D1, ${budget.used.external} appel externe`);
  assert.equal(budget.used.external, 0, 'webhook : aucun appel externe');
  // Recherche de points relais non gardée : un seul appel à Boxtal.
  const before = b.sim.requests.length;
  await b.api('GET', '/api/relay-points?postcode=75020');
  assert.equal(b.sim.requests.length, before + 1);
});

test('B18 migration 0012 sur une base 0011 peuplée : rien de modifié, réglages ajoutés ; sauvegarde sans le cache des relais', async () => {
  const b = await sandbox({ sender: false });
  const id = await b.relayOrder();
  await b.real.prepare(`UPDATE settings SET value = 'sandbox' WHERE key = 'boxtal_mode'`).run();
  const dump = await dumpDatabase(b.real);
  assert.equal(dump.tables.relay_points.length, 0, 'cache des points relais : schéma seul');
  assert.equal(dump.tables.relay_searches.length, 0);
  assert.ok(Array.isArray(dump.tables.shipping_labels) && Array.isArray(dump.tables.boxtal_events));
  // Base 0011 avec des données : 0012 n'ajoute que des tables et des réglages.
  const db = await emptyDatabase();
  await migrate(db, ['0001_commerce.sql', '0003_decisions_fondateur.sql', '0004_studio_auth.sql', '0005_revue_work.sql', '0006_studio_ecrans.sql',
    '0007_intentions_cgv.sql', '0008_envois_rapprochement.sql', '0009_notifications_fiables.sql', '0010_destinations_reception.sql', '0011_jeton_vapid_tentatives.sql']);
  await db.prepare(`UPDATE settings SET value = '5' WHERE key = 'low_stock_threshold'`).run();
  const settingsBefore = (await db.prepare('SELECT key, value FROM settings ORDER BY key').all()).results;
  await migrate(db, ['0012_boxtal_sandbox.sql']);
  const settingsAfter = (await db.prepare('SELECT key, value FROM settings ORDER BY key').all()).results;
  assert.deepEqual(settingsAfter.filter((s) => !s.key.startsWith('boxtal_') && !s.key.startsWith('relay_')), settingsBefore);
  assert.equal(settingsAfter.find((s) => s.key === 'boxtal_mode').value, 'off', 'Boxtal coupé après la mise à jour');
  await assert.rejects(migrate(db, ['0012_boxtal_sandbox.sql']), 'seconde application refusée (tables existantes)');
  assert.ok(id);
});

test('B19 réglages d’expédition : Face ID, expéditeur chiffré, saisies invalides refusées', async () => {
  const b = await sandbox({ sender: false });
  b.clock.t += 400; // confirmation Face ID précédente expirée
  assert.equal((await b.call('POST', '/api/admin/shipping/settings', { sender: SENDER })).body.error, 'stepup_required');
  for (const [body, field] of [[{ sender: { ...SENDER, phone: '12' } }, 'sender_phone'], [{ sender: { ...SENDER, email: 'pas-un-email' } }, 'sender_email'],
    [{ sender: { ...SENDER, postcode: '750' } }, 'sender_address'], [{ offer_relay: 'chronopost' }, 'offer_relay'], [{ parcel: { weight_kg: 0, length_cm: 1, width_cm: 1, height_cm: 1 } }, 'parcel'],
    [{ label_format: 'PNG' }, 'label_format']]) {
    const r = await b.sensitive('POST', '/api/admin/shipping/settings', body);
    assert.deepEqual([r.status, r.body.field], [400, field], JSON.stringify(body));
  }
  const saved = await b.sensitive('POST', '/api/admin/shipping/settings', { sender: SENDER, offer_home: 'MONR-DomicileFrance', parcel: { weight_kg: 0.8, length_cm: 30, width_cm: 25, height_cm: 5 } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.settings.parcel, { weight_kg: 0.8, length_cm: 30, width_cm: 25, height_cm: 5 });
  assert.equal(saved.body.settings.sender.phone, '+33600000001');
  const raw = await b.count(`SELECT value FROM settings WHERE key = 'boxtal_sender'`);
  assert.match(raw, /^v2\./, 'expéditeur chiffré');
  assert.equal(raw.includes('Essai') || raw.includes(SENDER.email), false);
  assert.equal(normalizePhone('06 39 98 00 01'), '+33639980001');
  assert.equal(normalizePhone('0033639980001'), '+33639980001');
  assert.equal(normalizePhone('12'), null);
});

test('B20 commande à domicile : adresse du client, offre domicile, aucun point relais ; écran Expéditions et santé', async () => {
  const b = await sandbox();
  const id = await b.homeOrder();
  const r = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.equal(r.body.result, 'created', JSON.stringify(r.body));
  const sent = b.sim.requests.find((x) => x.method === 'POST' && x.path === '/shipping/v3.1/shipping-order').body;
  assert.equal(sent.shippingOfferCode, 'MONR-DomicileFrance');
  assert.equal(sent.shipment.pickupPointCode, undefined);
  assert.deepEqual(sent.shipment.toAddress.location, { street: '5 rue Imaginaire', postalCode: '75012', city: 'Paris', countryIsoCode: 'FR' });
  assert.equal(sent.shipment.toAddress.additionalInformation, 'Bâtiment B');
  const view = (await b.call('GET', '/api/admin/shipping')).body;
  assert.deepEqual([view.status.ready, view.status.mode, view.settings.carrier_relay, view.settings.carrier_home], [true, 'sandbox', 'Chronopost', 'Mondial Relay']);
  assert.equal(view.callback_url, `${STUDIO}/webhooks/boxtal`);
  const health = (await b.call('GET', '/api/admin/health')).body;
  const row = health.checks.find((c) => c.name === 'Expéditions Boxtal');
  assert.deepEqual([row.state, row.detail.startsWith('Sandbox actif')], ['ok', true]);
  assert.equal(health.readiness.checks.find((c) => c.id === 'relays').ok, true);
  // Contrôle de connexion en lecture seule.
  const check = await b.call('POST', '/api/admin/shipping/check', {});
  assert.deepEqual(check.body, { ok: true, categories: 1 });
  assert.equal(b.sim.requests.filter((x) => x.method === 'POST').length, 1);
  // Points relais : identifiant, point inconnu, formes.
  assert.deepEqual(parseRelayId('bx.CHRP-Chrono2ShopDirect.TEST01'), { offer: 'CHRP-Chrono2ShopDirect', code: 'TEST01' });
  assert.equal(parseRelayId('TEST-RELAY-1'), null);
  assert.equal(pointFromBoxtal('CHRP-Chrono2ShopDirect', { parcelPoint: { code: 'a b' } }), null);
});

test('B21 limite de l’invocation atteinte avant l’envoi : échec sûr (rien n’est parti) ; confirmation en retard reçue par webhook sans fausse alerte', async () => {
  const b = await sandbox();
  const id = await b.relayOrder();
  const { requestLabel } = await import('../../backend/src/shipping.mjs');
  const c = b.context();
  const budgetError = Object.assign(new Error('budget_external'), { code: 'budget_exhausted' });
  const client = createBoxtal(b.env, { transport: async () => { throw budgetError; } });
  const r = await requestLabel(c.ctx, { ...c.deps, boxtal: client }, { orderId: id });
  assert.deepEqual([r.result, r.label.state, r.label.error.code], ['failed', 'failed', 'not_sent']);
  assert.equal(purchases(b), 0);
  // Réponse de création en retard : le webhook arrive avant elle, le bordereau est adopté sans « réponse perdue ».
  let lateLabel;
  b.sim.beforeCreate = async () => {
    lateLabel = await b.label(id);
    const pending = [...b.sim.orders.values()].length;
    const hook = await b.hook({ id: 'evt-avant-reponse', type: 'DOCUMENT_CREATED', shippingOrderId: `261128120${pending + 1}CHRPTEST${pending + 1}FR`,
      shipmentExternalId: lateLabel.external_id, payload: { documents: [] } });
    assert.equal(hook.body.result, 'recovered');
  };
  const done = await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  assert.deepEqual([done.body.result, done.body.order.shipping.label.state], ['created', 'created']);
  assert.equal(lateLabel.state, 'requesting');
  assert.equal(await b.count(`SELECT COUNT(*) FROM notifications WHERE kind IN ('label_recovered', 'label_uncertain')`), 0);
  assert.equal(await b.count(`SELECT COUNT(*) FROM notifications WHERE kind = 'label_created'`), 1);
});

test('B22 bordereau d’essai sans commande : expéditeur vers lui-même, un seul actif, suivi et annulation, aucune commande ni e-mail', async () => {
  const b = await sandbox();
  b.clock.t += 400; // confirmation Face ID précédente expirée
  assert.equal((await b.call('POST', '/api/admin/shipping/test-label', { method: 'home' })).body.error, 'stepup_required');
  const home = await b.sensitive('POST', '/api/admin/shipping/test-label', { method: 'home' });
  assert.equal(home.status, 200, JSON.stringify(home.body));
  assert.deepEqual([home.body.result, home.body.label.purpose, home.body.label.method, home.body.label.offer], ['created', 'test', 'home', 'MONR-DomicileFrance']);
  assert.match(home.body.label.external_id, /^SAYLESS-ESSAI-[0-9A-Z]{4}$/);
  const sent = b.sim.requests.find((x) => x.method === 'POST' && x.path === '/shipping/v3.1/shipping-order').body;
  assert.deepEqual(sent.shipment.toAddress, sent.shipment.fromAddress, 'essai : de l’expéditeur vers lui-même');
  assert.equal(sent.shipment.packages[0].value.value, 75);
  assert.equal(await b.count('SELECT COUNT(*) FROM orders'), 0, 'aucune commande créée');
  assert.equal((await b.sensitive('POST', '/api/admin/shipping/test-label', { method: 'relay' })).body.error, 'label_test_active');
  const id = home.body.label.id;
  // Suivi par webhook : bordereau seul (aucune étape de commande, aucun e-mail client).
  const lb = await b.real.prepare('SELECT * FROM shipping_labels WHERE id = ?').bind(id).first();
  assert.equal((await b.hook(b.tracked(lb, 'SHIPPED'))).status, 200);
  assert.deepEqual([(await b.real.prepare('SELECT tracking_status FROM shipping_labels WHERE id = ?').bind(id).first()).tracking_status,
    await b.count('SELECT COUNT(*) FROM order_events'), await b.count('SELECT COUNT(*) FROM mail_intents')], ['SHIPPED', 0, 0]);
  assert.equal((await b.sensitive('POST', `/api/admin/shipping/labels/${id}/cancel`, {})).body.error, 'label_not_cancellable', 'déposé : annulation refusée');
  await b.hook(b.tracked(lb, 'DELIVERED', 2));
  // Livré (état final) : un nouvel essai est possible ; essai en point relais au premier point disponible près de l'expéditeur.
  const relay = await b.sensitive('POST', '/api/admin/shipping/test-label', { method: 'relay' });
  assert.deepEqual([relay.body.result, relay.body.label.offer], ['created', 'CHRP-Chrono2ShopDirect']);
  const relaySent = b.sim.requests.filter((x) => x.method === 'POST' && x.path === '/shipping/v3.1/shipping-order').at(-1).body;
  assert.equal(relaySent.shipment.pickupPointCode, 'TEST01');
  assert.deepEqual(relaySent.shipment.toAddress.location, { street: '1 RUE DU TEST', postalCode: '75011', city: 'PARIS', countryIsoCode: 'FR' });
  const doc = await b.sensitive('POST', `/api/admin/shipping/labels/${relay.body.label.id}/document`, {});
  assert.equal(doc.body.ready, true);
  const cancelled = await b.sensitive('POST', `/api/admin/shipping/labels/${relay.body.label.id}/cancel`, {});
  assert.deepEqual([cancelled.body.result, cancelled.body.overview.tests[0].state], ['cancelled', 'cancelled']);
  // Réponse perdue sur un essai : décision par son identifiant.
  b.sim.fail('POST', '/shipping/v3.1/shipping-order', 'network');
  const lost = await b.sensitive('POST', '/api/admin/shipping/test-label', { method: 'home' });
  assert.equal(lost.body.result, 'uncertain');
  assert.equal(lost.body.overview.attention[0].order, null);
  const decided = await b.sensitive('POST', `/api/admin/shipping/labels/${lost.body.label.id}/decision`, { decision: 'absent' });
  assert.equal(decided.body.overview.tests[0].state, 'failed');
  assert.equal((await b.sensitive('POST', '/api/admin/orders/00000000-0000-4000-8000-000000000000/label', {})).body.error, 'not_found');
});

test('B23 webhook : corps trop grand ou illisible refusé ; panne pendant le traitement = 500, événement non marqué traité, renvoi appliqué une seule fois, notification comprise', async () => {
  const b = await sandbox();
  b.env.RESEND_API_KEY = 'fixture-seulement';
  b.env.EMAIL_FROM = 'SAYLESS <recette@example.com>';
  const id = await b.relayOrder();
  await b.sensitive('POST', `/api/admin/orders/${id}/label`, {});
  const lb = await b.label(id);
  // Signés, mais trop grand (plus de 64 Kio) ou illisible : refusés, rien n'est enregistré.
  assert.equal((await b.hook(null, { raw: JSON.stringify({ id: 'evt-gros', type: 'TRACKING_CHANGED', pad: 'x'.repeat(70000) }) })).status, 413);
  assert.equal((await b.hook(null, { raw: '{"id":' })).status, 400);
  // Panne au milieu du traitement (ici, la notification) : 500 pour que Boxtal renvoie l'événement.
  const event = b.tracked(lb, 'SHIPPED');
  const saved = Object.getOwnPropertyDescriptor(b.deps, 'notify');
  b.deps.notify = async () => { throw new Error('panne simulée'); };
  const failed = await b.hook(event);
  assert.deepEqual([failed.status, failed.body.error], [500, 'retry_later']);
  assert.equal(await b.count('SELECT COUNT(*) FROM boxtal_events'), 0, 'événement non marqué traité : le renvoi sera appliqué');
  if (saved) Object.defineProperty(b.deps, 'notify', saved); else delete b.deps.notify;
  const retried = await b.hook(event);
  assert.deepEqual([retried.status, retried.body.result], [200, 'applied']);
  assert.equal((await b.hook(event)).body.duplicate, true);
  // Effets uniques malgré deux traitements : étape « expédiée », e-mail au client, événement, et la
  // notification « Colis expédié » manquée au premier passage, émise au renvoi.
  assert.deepEqual([await b.count(`SELECT COUNT(*) FROM order_events WHERE order_id = ? AND kind = 'shipped'`, id),
    await b.count('SELECT COUNT(*) FROM mail_intents WHERE dedupe = ?', `shipped:${id}`), await b.count('SELECT COUNT(*) FROM boxtal_events'),
    await b.count(`SELECT COUNT(*) FROM notifications WHERE kind = 'parcel_shipped' AND ref = ?`, id)], [1, 1, 1, 1]);
  assert.equal((await b.label(id)).tracking_status, 'SHIPPED');
  // Statut renvoyé plus tard (IN_TRANSIT, même étape) : aucune nouvelle notification.
  assert.equal((await b.hook(b.tracked(lb, 'IN_TRANSIT', 2))).status, 200);
  assert.equal(await b.count(`SELECT COUNT(*) FROM notifications WHERE kind = 'parcel_shipped' AND ref = ?`, id), 1);
});
