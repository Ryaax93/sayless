// Corrections du contre-audit Boxtal de Work (29 novembre 2026), cas complémentaires des dix
// critères BX-R1 à BX-R7 (tests/review/boxtal-open-issues.test.mjs, inchangés) : politique « Coupé »
// route par route, notifications écrites avec leur transition (création, balayage, renvoi), suivi
// ordonné et concurrent, identité des incidents, abonnements coordonnés, devis stricts,
// restauration d'une sauvegarde ancienne, webhook et client bornés, migration 0013. Boxtal est
// SIMULÉ (boxtal-sim.mjs) : aucune requête réelle, aucun achat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, mkdtemp, mkdir, writeFile, cp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { PII, downable, emptyDatabase, migrate, startDatabases, stopDatabases } from './helpers.mjs';
import { STUDIO, studio } from './studio-helpers.mjs';
import { BX, boxtalSim } from './boxtal-sim.mjs';
import { handleOps, runScheduled } from '../../backend/src/routes.mjs';
import { boxtalSignature, createBoxtal, parseQuote } from '../../backend/src/boxtal.mjs';
import { RESTORE_HOLDS_TABLE, SUBSCRIPTION_LEASE, SUBSCRIPTION_QUARANTINE, providerTime, trackingDecision } from '../../backend/src/shipping.mjs';
import { dumpDatabase, restoreDatabase } from '../../backend/src/backup.mjs';

before(startDatabases);
after(stopDatabases);

const SENDER = { first_name: 'Expéditeur', last_name: 'Test', email: 'expediteur.test@example.com', phone: '06 00 00 00 01',
  street: '10 rue de l’Essai', postcode: '75011', city: 'Paris' };
const CUSTOMER = { ...PII, name: 'Cliente Fictive', email: 'cliente.fictive@example.com', phone: '+33600000002',
  address: { line1: '5 rue Imaginaire', postal_code: '75012', city: 'Paris', country: 'FR' } };
const SUB_PATH = '/shipping/v3.1/subscription';

async function sandbox({ stocks = { 'TEST-M': 6 } } = {}) {
  const b = await studio(stocks);
  Object.assign(b.env, BX);
  b.sim = boxtalSim(b.clock);
  delete b.deps.relays;
  b.deps.transport = b.sim.transport;
  const { auth } = await b.enroll();
  b.auth = auth;
  b.clock.t += 400;
  b.sensitive = async (method, path, body = {}) => {
    await b.stepUp(auth);
    return b.call(method, path, body);
  };
  await b.real.prepare(`UPDATE settings SET value = 'sandbox' WHERE key = 'boxtal_mode'`).run();
  assert.equal((await b.sensitive('POST', '/api/admin/shipping/settings', { sender: SENDER })).status, 200);
  b.mode = (mode) => b.real.prepare(`UPDATE settings SET value = ? WHERE key = 'boxtal_mode'`).bind(mode).run();
  b.order = async (ip = '10.80.0.1', shipping = 'home') => {
    let extra = {};
    if (shipping === 'relay') {
      const points = await b.api('GET', '/api/relay-points?postcode=75011', { ip });
      assert.equal(points.status, 200, JSON.stringify(points.body));
      extra = { relay_id: points.body.points[0].id };
    }
    const res = await b.buy('TEST-M', ip, { shipping, ...extra, customer: CUSTOMER });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (await b.real.prepare('SELECT id FROM orders WHERE stripe_session_id = ?').bind(res.sid).first()).id;
  };
  b.label = (id) => b.real.prepare('SELECT * FROM shipping_labels WHERE order_id = ? ORDER BY attempt DESC LIMIT 1').bind(id).first();
  b.hook = async (body, { env = b.env, headers = {}, raw } = {}) => {
    const text = raw ?? JSON.stringify(body);
    const res = await handleOps(new Request(`${STUDIO}/webhooks/boxtal`, { method: 'POST', body: text,
      headers: { 'Content-Type': 'application/json', 'x-bxt-signature': await boxtalSignature(text, BX.BOXTAL_WEBHOOK_SECRET), ...headers } }), env, { deps: b.deps });
    return { status: res.status, body: await res.json() };
  };
  // Événement de suivi fabriqué : statut et date du transporteur choisis (null = sans date).
  b.track = (label, status, at, id = `evt-${crypto.randomUUID()}`) => ({ id, type: 'TRACKING_CHANGED', shippingOrderId: label.boxtal_id,
    shipmentExternalId: label.external_id, payload: { trackings: [{ status, trackingNumber: 'CR12345678', packageTrackingUrl: 'https://www.laposte.fr/outils/suivre-vos-envois?code=12345678',
      ...(at ? { trackingDateTime: at } : {}), isFinal: ['DELIVERED', 'RETURNED'].includes(status) }] } });
  b.posts = () => b.sim.requests.filter((r) => r.method === 'POST').length;
  return b;
}
const notes = (b, kind) => b.count('SELECT COUNT(*) FROM notifications WHERE kind = ?', kind);

test('BC01 « Coupé » côté serveur, route par route : aucun appel à Boxtal sauf « Vérifier » ; webhooks des colis créés appliqués ; production et environnement inconnu refusés', async () => {
  const b = await sandbox();
  const id = await b.order('10.80.1.1');
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${id}/label`)).body.result, 'created');
  const lb = await b.label(id);
  const other = await b.order('10.80.1.2');
  b.sim.loseCreate = true;
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${other}/label`)).body.result, 'uncertain');
  b.sim.loseCreate = false;
  await b.mode('off');
  const before = b.sim.requests.length;
  const refused = [
    ['POST', `/api/admin/orders/${other}/label-decision`, { decision: 'exists', boxtal_ref: [...b.sim.orders.keys()][1] }],
    ['POST', `/api/admin/orders/${id}/label-document`, {}], ['POST', `/api/admin/orders/${id}/label-cancel`, {}],
    ['POST', '/api/admin/shipping/subscribe', {}], ['POST', '/api/admin/shipping/test-label', { method: 'home' }],
  ];
  for (const [method, path, body] of refused) {
    const r = await b.sensitive(method, path, body);
    assert.deepEqual([r.status, r.body.error], [409, 'shipping_off'], path);
  }
  for (const [path, body] of [[`/api/admin/orders/${id}/label-refresh`, {}], ['/api/admin/shipping/simulate', { postcode: '69001', city: 'Lyon' }]]) {
    const r = await b.call('POST', path, body);
    assert.deepEqual([r.status, r.body.error], [409, 'shipping_off'], path);
  }
  const third = await b.order('10.80.1.3');
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${third}/label`)).body.error, 'shipping_off');
  assert.equal((await b.api('GET', '/api/relay-points?postcode=75011', { ip: '10.80.1.9' })).body.error, 'relay_unavailable');
  b.clock.t = Math.floor(b.clock.t / 600) * 600 + 180 + 600; // minute 3 : relève prévue, mais Boxtal coupé
  await runScheduled(b.env, { deps: b.deps });
  assert.equal(b.sim.requests.length, before, 'aucun appel à Boxtal quand il est coupé');
  // « Vérifier la connexion » : seule lecture permise, demandée explicitement.
  const check = await b.call('POST', '/api/admin/shipping/check', {});
  assert.deepEqual([check.status, check.body.ok], [200, true]);
  assert.deepEqual(b.sim.requests.slice(before).map((r) => `${r.method} ${r.path}`), ['GET /shipping/v3.1/content-category']);
  // Décision locale « aucun envoi » : permise (aucun appel).
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${other}/label-decision`, { decision: 'absent' })).status, 200);
  // Webhook d'un colis déjà créé : appliqué (information reçue, aucun appel).
  assert.equal((await b.hook(b.track(lb, 'SHIPPED', '2026-11-28 10:00:00'))).status, 200);
  assert.equal((await b.label(id)).tracking_status, 'SHIPPED');
  assert.equal(b.sim.requests.length, before + 1);
  // Production ou environnement inconnu : webhook refusé avant toute écriture ; aucun client Boxtal.
  for (const [ENVIRONMENT, code] of [['production', 'production_refused'], ['preview', 'environment_refused']]) {
    const events = await b.count('SELECT COUNT(*) FROM boxtal_events');
    const r = await b.hook(b.track(lb, 'DELIVERED', '2026-11-28 12:00:00'), { env: { ...b.env, ENVIRONMENT } });
    assert.deepEqual([r.status, r.body.error], [403, code]);
    assert.equal(await b.count('SELECT COUNT(*) FROM boxtal_events'), events);
    assert.equal(createBoxtal({ ...BX, ENVIRONMENT }), null);
  }
  assert.equal((await b.label(id)).tracking_status, 'SHIPPED');
  b.env.ENVIRONMENT = 'production';
  const prod = await b.call('POST', '/api/admin/shipping/check', {});
  assert.deepEqual([prod.body.error, prod.body.reason], ['not_configured', 'production_refused']);
  b.env.ENVIRONMENT = 'test';
});

test('BC02 notifications écrites avec la transition : panne au moment de la création ou du balayage, puis reprise ; une seule alerte, aucun rachat', async () => {
  const b = await sandbox();
  const id = await b.order('10.80.2.1');
  // Boxtal crée la commande, puis la base refuse le lot « créé » (notification comprise) : rien d'écrit.
  b.env.DB.state.failWhen = (text) => text.includes('INSERT INTO notifications');
  const r = await b.sensitive('POST', `/api/admin/orders/${id}/label`);
  b.env.DB.state.failWhen = null;
  assert.equal(r.status, 503);
  assert.deepEqual([(await b.label(id)).state, b.sim.purchases], ['requesting', 1]);
  assert.equal(await notes(b, 'label_created'), 0);
  // Balayage : la panne revient pendant le lot « à vérifier » ; rien n'est écrit, il sera refait.
  b.clock.t += 180;
  b.env.DB.state.failWhen = (text) => text.includes('INSERT INTO notifications');
  await runScheduled(b.env, { deps: b.deps }).catch(() => {});
  b.env.DB.state.failWhen = null;
  assert.deepEqual([(await b.label(id)).state, await notes(b, 'label_uncertain')], ['requesting', 0]);
  await runScheduled(b.env, { deps: b.deps });
  await runScheduled(b.env, { deps: b.deps });
  assert.deepEqual([(await b.label(id)).state, await notes(b, 'label_uncertain')], ['uncertain', 1]);
  // Le webhook de Boxtal la retrouve : une alerte « retrouvé », aucun second achat.
  const ref = [...b.sim.orders.keys()][0];
  const lb = await b.label(id);
  const doc = { id: 'evt-bc02', type: 'DOCUMENT_CREATED', shippingOrderId: ref, shipmentExternalId: lb.external_id, payload: { documents: [{ type: 'LABEL' }] } };
  assert.equal((await b.hook(doc)).body.result, 'recovered');
  assert.deepEqual([(await b.label(id)).state, await notes(b, 'label_recovered'), await notes(b, 'label_ready'), b.sim.purchases], ['created', 1, 1, 1]);
  assert.equal((await b.hook(doc)).body.duplicate, true);
  assert.equal(await b.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'label_recovered'`), 1);
});

test('BC03 suivi ordonné : dates égales, absentes, reprise après une tentative manquée, retour après livraison, événements simultanés et lecture ancienne', async () => {
  // Règles pures d'abord.
  assert.equal(providerTime('2026-11-28 10:00:00'), providerTime('2026-11-28T10:00:00Z'));
  assert.equal(providerTime('2026-11-28T11:00:00+01:00'), providerTime('2026-11-28 10:00:00'));
  assert.equal(providerTime('28/11/2026'), null);
  const row = (status, at, final = 0) => ({ tracking_status: status, tracking_event_at: at, final });
  assert.equal(trackingDecision(row('OUT_FOR_DELIVERY', 100), 'IN_TRANSIT', 100), 'stale', 'même date, rang inférieur');
  assert.equal(trackingDecision(row('IN_TRANSIT', null), 'SHIPPED', null), 'stale', 'sans date, rang inférieur');
  assert.equal(trackingDecision(row('FAILED_ATTEMPT', 100), 'OUT_FOR_DELIVERY', 200), 'apply', 'reprise après tentative manquée');
  assert.equal(trackingDecision(row('FAILED_ATTEMPT', null), 'OUT_FOR_DELIVERY', null), 'apply', 'même rang sans date');
  assert.equal(trackingDecision(row('DELIVERED', 300, 1), 'RETURNED', 400), 'stale', 'retour après livraison ignoré');
  assert.equal(trackingDecision(row('DELIVERED', 300, 1), 'DELIVERED', null), 'same');
  const b = await sandbox();
  b.env.RESEND_API_KEY = 'fixture-seulement';
  b.env.EMAIL_FROM = 'SAYLESS <recette@example.com>';
  const id = await b.order('10.80.3.1');
  await b.sensitive('POST', `/api/admin/orders/${id}/label`);
  let lb = await b.label(id);
  // Livré d'abord, ancien « en route » ensuite : aucune étape, aucun e-mail tardif, aucune annulation.
  assert.equal((await b.hook(b.track(lb, 'DELIVERED', '2026-11-28 15:00:00'))).status, 200);
  assert.equal((await b.hook(b.track(lb, 'IN_TRANSIT', '2026-11-28 09:00:00'))).status, 200);
  assert.equal((await b.hook(b.track(lb, 'RETURNED', '2026-11-28 18:00:00'))).status, 200);
  lb = await b.label(id);
  assert.deepEqual([lb.tracking_status, lb.final], ['DELIVERED', 1]);
  assert.equal(await b.count(`SELECT COUNT(*) FROM mail_intents WHERE kind = 'order_shipped'`), 0, 'pas d’e-mail « en route » après la livraison');
  assert.equal(await b.count(`SELECT COUNT(*) FROM order_events WHERE order_id = ? AND kind = 'returned'`, id), 0);
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${id}/label-cancel`)).body.error, 'label_not_cancellable');
  // Deux événements simultanés, dans les deux ordres : le plus récent l'emporte toujours.
  for (const order of [['SHIPPED', 'OUT_FOR_DELIVERY'], ['OUT_FOR_DELIVERY', 'SHIPPED']]) {
    const oid = await b.order(`10.80.3.${order[0].length}`);
    await b.sensitive('POST', `/api/admin/orders/${oid}/label`);
    const l = await b.label(oid);
    const at = { SHIPPED: '2026-11-28 08:00:00', OUT_FOR_DELIVERY: '2026-11-28 11:00:00' };
    const replies = await Promise.all(order.map((s) => b.hook(b.track(l, s, at[s]))));
    assert.ok(replies.every((x) => x.status === 200), JSON.stringify(replies));
    assert.equal((await b.label(oid)).tracking_status, 'OUT_FOR_DELIVERY', order.join(' puis '));
    assert.equal(await b.count(`SELECT COUNT(*) FROM order_events WHERE order_id = ? AND kind = 'shipped'`, oid), 1);
  }
  // Lecture ancienne avant un lot plus récent : le lot de l'ancien statut échoue sur la version et
  // la décision est recalculée sur la ligne à jour.
  const oid = await b.order('10.80.3.9');
  await b.sensitive('POST', `/api/admin/orders/${oid}/label`);
  const l = await b.label(oid);
  let fired = false;
  b.env.DB.state.beforeBatch = async (texts) => {
    if (fired || !texts.some((t) => t.includes('UPDATE shipping_labels SET tracking_status'))) return false;
    fired = true;
    assert.equal((await b.hook(b.track(l, 'DELIVERED', '2026-11-28 16:00:00'))).status, 200);
    return true;
  };
  assert.equal((await b.hook(b.track(l, 'SHIPPED', '2026-11-28 07:00:00'))).status, 200);
  assert.ok(fired);
  const after = await b.label(oid);
  assert.deepEqual([after.tracking_status, after.final], ['DELIVERED', 1]);
  assert.equal(await b.count(`SELECT tracking FROM shipments WHERE order_id = ?`, oid), 'delivered');
});

test('BC04 incidents : un incident relu ne réalerte pas ; un nouvel incident après reprise, un incident daté plus récent et un incident après livraison alertent une fois', async () => {
  const b = await sandbox();
  const id = await b.order('10.80.4.1');
  await b.sensitive('POST', `/api/admin/orders/${id}/label`);
  const lb = await b.label(id);
  const send = (status, at) => b.hook(b.track(lb, status, at));
  await send('EXCEPTION', null);
  await send('EXCEPTION', null);
  assert.equal(await notes(b, 'parcel_incident'), 1, 'même incident sans date');
  await send('IN_TRANSIT', null);
  await send('EXCEPTION', null);
  assert.equal(await notes(b, 'parcel_incident'), 2, 'nouvel incident après reprise');
  await send('EXCEPTION', '2026-11-28 10:00:00');
  assert.equal(await notes(b, 'parcel_incident'), 2, 'même incident, désormais daté');
  await send('EXCEPTION', '2026-11-28 12:00:00');
  await send('EXCEPTION', '2026-11-28 12:00:00');
  assert.equal(await notes(b, 'parcel_incident'), 3, 'incident daté plus récent : une alerte');
  await send('DELIVERED', '2026-11-28 14:00:00');
  await send('EXCEPTION', '2026-11-28 13:00:00');
  assert.equal(await notes(b, 'parcel_incident'), 3, 'incident plus ancien que la livraison : ignoré');
  await send('EXCEPTION', '2026-11-28 16:00:00');
  await send('EXCEPTION', '2026-11-28 16:00:00');
  assert.equal(await notes(b, 'parcel_incident'), 4, 'incident après livraison : une alerte');
  const after = await b.label(id);
  assert.deepEqual([after.tracking_status, after.final, after.incident_seq], ['DELIVERED', 1, 4]);
});

test('BC05 abonnements : réponse perdue (créé ou non chez Boxtal), bail et relecture, secret changé, doublon existant, preuve par un webhook signé', async () => {
  const b = await sandbox();
  const base = b.deps.transport;
  // 1. Boxtal crée l'abonnement, la réponse se perd : à relancer, jamais recréé à l'aveugle.
  let lose = 1;
  b.deps.transport = async (url, init) => {
    const res = await base(url, init);
    if (init.method === 'POST' && new URL(url).pathname === SUB_PATH && lose > 0) { lose -= 1; throw new TypeError('fetch failed'); }
    return res;
  };
  const first = await b.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.deepEqual([first.status, first.body.error], [503, 'subscription_uncertain']);
  // Relance immédiate : la liste de Boxtal montre l'abonnement créé ; il est adopté, rien n'est recréé.
  const again = await b.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(b.sim.subscriptions.map((s) => s.eventType).sort(), ['DOCUMENT_CREATED', 'TRACKING_CHANGED']);
  assert.deepEqual(again.body.unverified, ['DOCUMENT_CREATED'], 'abonnement retrouvé : secret à confirmer par un webhook');
  const pending = (await b.call('GET', '/api/admin/health')).body.checks.find((c) => c.name === 'Expéditions Boxtal');
  assert.match(pending.detail, /abonnement bordereaux : secret à confirmer par le premier webhook/);
  // Un webhook signé de ce type le confirme.
  const id = await b.order('10.80.5.1');
  await b.sensitive('POST', `/api/admin/orders/${id}/label`);
  const lb = await b.label(id);
  assert.equal((await b.hook({ id: 'evt-bc05', type: 'DOCUMENT_CREATED', shippingOrderId: lb.boxtal_id, shipmentExternalId: lb.external_id, payload: { documents: [] } })).status, 200);
  const items = (await b.call('GET', '/api/admin/shipping')).body.subscriptions.items;
  assert.deepEqual(items.map((i) => [i.event, i.state, i.verified, i.secret_proven]),
    [['DOCUMENT_CREATED', 'active', true, true], ['TRACKING_CHANGED', 'active', false, true]], 'webhook signé : secret de l’abonnement retrouvé prouvé');
  // 2. Secret du Worker changé : échec explicite, aucun second abonnement, y compris pour l'abonnement
  // retrouvé sans réponse (son secret n'est connu que par la preuve du webhook).
  const posts = b.posts();
  b.env.BOXTAL_WEBHOOK_SECRET = 'b'.repeat(64);
  const rotated = await b.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.deepEqual([rotated.status, rotated.body.error], [409, 'subscription_secret_changed']);
  assert.deepEqual(rotated.body.problems.map((p) => [p.event, p.code]), [['DOCUMENT_CREATED', 'secret_changed'], ['TRACKING_CHANGED', 'secret_changed']]);
  assert.equal(b.posts(), posts);
  const health = (await b.call('GET', '/api/admin/health')).body.checks.find((c) => c.name === 'Expéditions Boxtal');
  assert.match(health.detail, /secret du webhook changé/);
  b.env.BOXTAL_WEBHOOK_SECRET = BX.BOXTAL_WEBHOOK_SECRET;
  // 2b. Abonnement remplacé chez Boxtal (autre identifiant, secret inconnu) : l'ancienne preuve ne vaut
  // pas pour lui ; il redevient « à confirmer », sans création.
  b.sim.subscriptions.find((s) => s.eventType === 'DOCUMENT_CREATED').id = 'sub-remplace';
  const replaced = await b.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.deepEqual(replaced.body.unverified, ['DOCUMENT_CREATED']);
  const later = (await b.call('GET', '/api/admin/shipping')).body.subscriptions.items;
  assert.deepEqual(later.map((i) => [i.event, i.verified, i.secret_proven]), [['DOCUMENT_CREATED', false, false], ['TRACKING_CHANGED', false, true]]);
  assert.equal(b.posts(), posts);
  // 3. Abonnements en double déjà chez Boxtal : signalés, jamais un troisième.
  b.sim.subscriptions.push({ ...b.sim.subscriptions[0], id: 'sub-doublon' });
  const dup = await b.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.deepEqual([dup.status, dup.body.error], [409, 'subscription_duplicate']);
  assert.equal(b.posts(), posts);
  // 4. Réponse perdue SANS création chez Boxtal (BX2-R2) : la tentative reste enregistrée ; jamais
  // reprise automatiquement, ni pendant le bail ni après ; seulement après la quarantaine ET ta
  // confirmation explicite (Face ID), journalisée.
  const c = await sandbox();
  c.sim.fail('POST', SUB_PATH, 'network');
  assert.equal((await c.sensitive('POST', '/api/admin/shipping/subscribe')).body.error, 'subscription_uncertain');
  const during = await c.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.deepEqual([during.status, during.body.error], [409, 'subscription_in_progress'], 'tentative récente : rien de recréé');
  c.clock.t += SUBSCRIPTION_LEASE + 1;
  const expired = await c.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.deepEqual([expired.status, expired.body.error], [409, 'subscription_in_progress'], 'bail expiré : tentative incertaine jamais reprise');
  c.clock.t += SUBSCRIPTION_QUARANTINE;
  const unconfirmed = await c.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.deepEqual([unconfirmed.status, unconfirmed.body.error], [503, 'subscription_uncertain'], 'après la quarantaine : confirmation exigée');
  assert.deepEqual(unconfirmed.body.problems.filter((x) => x.confirmable).map((x) => x.event), ['DOCUMENT_CREATED']);
  assert.equal(c.sim.subscriptions.length, 1, 'aucune création sans confirmation');
  const confirmed = await c.sensitive('POST', '/api/admin/shipping/subscribe', { confirm_absent: ['DOCUMENT_CREATED'] });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.deepEqual(c.sim.subscriptions.map((s) => s.eventType).sort(), ['DOCUMENT_CREATED', 'TRACKING_CHANGED']);
  assert.equal(await c.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'boxtal_subscription_absent' AND target = 'DOCUMENT_CREATED'`), 1);
});

test('BC06 devis stricts : montants, décimales, devise et cohérence HT/TTC ; offres écartées comptées dans la simulation', async () => {
  const offer = (price, code = 'DomicileFrance') => `<offer><operator><code>MONR</code></operator><service><code>${code}</code></service><price>${price}</price>`
    + '<delivery><type><code>HOME</code></type></delivery></offer>';
  const xml = (...offers) => `<cotation><shipment>${offers.join('')}</shipment></cotation>`;
  const ok = parseQuote(xml(offer('<currency>eur</currency><tax-exclusive>6,5</tax-exclusive><tax-inclusive>7.805</tax-inclusive>')));
  assert.deepEqual(ok.map((o) => [o.ht_cents, o.ttc_cents]), [[650, 781]]);
  for (const bad of ['<currency>EUR</currency><tax-exclusive></tax-exclusive><tax-inclusive>7</tax-inclusive>',
    '<tax-exclusive>6</tax-exclusive><tax-inclusive>7</tax-inclusive>', '<currency>EUR</currency><tax-exclusive>-6</tax-exclusive><tax-inclusive>7</tax-inclusive>',
    '<currency>EUR</currency><tax-exclusive>6 €</tax-exclusive><tax-inclusive>7</tax-inclusive>', '<currency>EUR</currency><tax-exclusive>8</tax-exclusive><tax-inclusive>7</tax-inclusive>',
    '<currency>GBP</currency><tax-exclusive>6</tax-exclusive><tax-inclusive>7</tax-inclusive>']) {
    const parsed = parseQuote(xml(offer(bad)));
    assert.deepEqual([parsed.length, parsed.rejected], [0, 1], bad);
  }
  const b = await sandbox();
  b.sim.quote = xml(offer('<currency>USD</currency><tax-exclusive>6</tax-exclusive><tax-inclusive>7.2</tax-inclusive>'),
    offer('<currency>EUR</currency><tax-exclusive>3.80</tax-exclusive><tax-inclusive>4.56</tax-inclusive>', 'CpourToi'));
  const sim = await b.call('POST', '/api/admin/shipping/simulate', { postcode: '69001', city: 'Lyon' });
  assert.equal(sim.status, 200, JSON.stringify(sim.body));
  assert.deepEqual([sim.body.home, sim.body.count, sim.body.rejected], [null, 1, 1], 'offre réglée en dollars : aucune marge');
  // Tarifs payés par le client inchangés.
  assert.deepEqual((await b.rows('SELECT method, cents FROM shipping_rates ORDER BY method')).map((r) => [r.method, r.cents]), [['home', 850], ['relay', 490]]);
});

test('BC07 restauration d’une copie ancienne : commandes encore expédiables « à vérifier », décision du fondateur, jamais de rachat automatique', async () => {
  const b = await sandbox();
  const before = await b.order('10.80.7.1'); // bordereau acheté AVANT la copie
  await b.sensitive('POST', `/api/admin/orders/${before}/label`);
  const after = await b.order('10.80.7.2'); // bordereau acheté APRÈS la copie
  const absent = await b.order('10.80.7.3'); // jamais de bordereau
  const shipped = await b.order('10.80.7.4'); // expédiée à la main
  await b.real.prepare(`INSERT INTO order_events (order_id, kind, detail, actor, at) VALUES (?, 'shipped', '{}', 'fondateur', ?)`).bind(shipped, b.clock.now()).run();
  const snapshot = await dumpDatabase(b.real);
  await b.sensitive('POST', `/api/admin/orders/${after}/label`);
  const lost = await b.label(after);
  assert.equal(b.sim.purchases, 2);
  const restored = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(restored, snapshot, { createdAt: b.clock.now() - 3600, now: b.clock.now() }), []);
  b.real = restored;
  b.env.DB = downable(restored);
  const placeholders = await b.rows(`SELECT order_id, state, error_code FROM shipping_labels WHERE error_code = 'restored_backup' ORDER BY order_id`);
  assert.deepEqual(placeholders.map((r) => r.order_id).sort(), [after, absent].sort());
  assert.ok(placeholders.every((r) => r.state === 'uncertain'));
  assert.equal((await b.label(before)).state, 'created', 'bordereau connu de la copie inchangé');
  // Aucun nouvel achat tant que le fondateur n'a pas tranché.
  for (const id of [after, absent]) assert.equal((await b.sensitive('POST', `/api/admin/orders/${id}/label`)).body.result, 'in_progress');
  assert.equal(b.sim.purchases, 2);
  const health = (await b.call('GET', '/api/admin/health')).body.checks.find((c) => c.name === 'Expéditions Boxtal');
  assert.match(health.detail, /2 bordereau\(x\) à vérifier/);
  // « Il existe » : référence relue chez Boxtal, bordereau rattaché ; « aucun envoi » : nouvel achat permis.
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${after}/label-decision`, { decision: 'exists', boxtal_ref: lost.boxtal_id })).status, 200);
  assert.deepEqual([(await b.label(after)).state, (await b.label(after)).boxtal_id], ['created', lost.boxtal_id]);
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${absent}/label-decision`, { decision: 'absent' })).status, 200);
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${absent}/label`)).body.result, 'created');
  assert.equal(b.sim.purchases, 3);
  assert.equal(await b.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'label_decided'`), 2);
  // Copie d'un schéma sans expéditions : restaurée sans erreur ni ajout.
  const old = await emptyDatabase();
  const files = (await readdir(new URL('../../backend/migrations/', import.meta.url))).filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < '0012').sort();
  await migrate(old, files);
  const target = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(target, await dumpDatabase(old)), []);
});

test('BC08 webhook et client bornés : taille annoncée ou réelle au-delà de 64 Kio refusée sans lecture complète ; redirection et réponse trop grande jamais suivies', async () => {
  const b = await sandbox();
  let read = 0;
  const stream = (size) => new ReadableStream({ pull(ctrl) { read += 16384; ctrl.enqueue(new Uint8Array(16384)); if (read >= size) ctrl.close(); } }, { highWaterMark: 0 });
  const post = (body, headers = {}) => handleOps(new Request(`${STUDIO}/webhooks/boxtal`, { method: 'POST', body, duplex: 'half', headers: { 'x-bxt-signature': '0'.repeat(64), ...headers } }), b.env, { deps: b.deps });
  assert.equal((await post(stream(1 << 20), { 'Content-Length': String(1 << 20) })).status, 413);
  assert.equal(read, 0, 'taille annoncée : rien lu');
  assert.equal((await post(stream(1 << 20))).status, 413);
  assert.ok(read <= 131072, `lecture arrêtée peu après 64 Kio (${read} octets lus sur 1 Mio)`);
  // Redirection : lecture refusée (passagère), création « à vérifier », jamais suivie.
  const redirect = async (url, init) => (new URL(url).pathname.startsWith('/shipping/') && init.method !== 'GET' ? new Response(null, { status: 302, headers: { Location: 'https://ailleurs.example/' } }) : b.sim.transport(url, init));
  b.deps.transport = redirect;
  const id = await b.order('10.80.8.1');
  assert.equal((await b.sensitive('POST', `/api/admin/orders/${id}/label`)).body.result, 'uncertain');
  assert.equal(b.sim.purchases, 0);
  b.deps.transport = async (url, init) => (new URL(url).pathname.endsWith('/content-category') ? new Response('x'.repeat(600 * 1024), { status: 200 }) : b.sim.transport(url, init));
  assert.deepEqual((await b.call('POST', '/api/admin/shipping/check', {})).body, { ok: false, code: 'transient_200' });
});

test('BC09 migration 0013 : base 0012 peuplée conservée, colonnes par défaut, Boxtal toujours coupé ; vrai Wrangler local, seconde application sans effet', async () => {
  const db = await emptyDatabase();
  const files = (await readdir(new URL('../../backend/migrations/', import.meta.url))).filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < '0013').sort();
  await migrate(db, files);
  await db.batch([db.prepare(`INSERT INTO shipping_labels (id, order_id, purpose, attempt, external_id, mode, method, offer, state, requested_at, updated_at, tracking_status, final)
    VALUES ('lbl-essai', NULL, 'test', 1, 'SAYLESS-ESSAI-0001', 'sandbox', 'home', 'MONR-DomicileFrance', 'created', 1, 2, 'SHIPPED', 0)`),
  db.prepare(`INSERT INTO boxtal_events (id, type, label_id, received_at, result) VALUES ('evt-0012', 'TRACKING_CHANGED', 'lbl-essai', 3, 'applied')`)]);
  const before = await dumpDatabase(db);
  await migrate(db, ['0013_boxtal_corrections.sql']);
  const migrated = await dumpDatabase(db);
  for (const [name, rows] of Object.entries(before.tables)) {
    const cols = rows.length ? Object.keys(rows[0]) : [];
    assert.deepEqual(migrated.tables[name].map((r) => Object.fromEntries(cols.map((c) => [c, r[c]]))), rows, name);
  }
  const label = migrated.tables.shipping_labels[0];
  assert.deepEqual([label.rev, label.mark, label.tracking_event_at, label.incident_seq, label.incident_key], [0, null, null, 0, null]);
  assert.deepEqual(migrated.tables.boxtal_subscriptions, []);
  assert.equal(migrated.tables.settings.find((s) => s.key === 'boxtal_mode').value, 'off');
  // Vrai CLI Wrangler, exclusivement --local, identifiant fictif.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'sayless-0013-'));
  const folder = join(dir, 'migrations');
  const config = join(dir, 'wrangler.json');
  await mkdir(folder);
  await writeFile(config, JSON.stringify({ name: 'sayless-0013-local', compatibility_date: '2026-05-15',
    d1_databases: [{ binding: 'DB', database_name: 'sayless-0013-local', database_id: '11111111-2222-4333-8444-666666666666', migrations_dir: folder }] }));
  const run = (args) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [join(root, 'node_modules/wrangler/bin/wrangler.js'), 'd1', ...args, '--local', '-c', config, '--persist-to', join(dir, 'state')],
      { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(out + err))));
  });
  const sql = async (query) => JSON.parse(await run(['execute', 'DB', '--json', '--command', query]))[0].results;
  try {
    for (const n of files) await cp(join(root, 'backend/migrations', n), join(folder, n));
    await run(['migrations', 'apply', 'DB']);
    await sql(`INSERT INTO shipping_labels (id, order_id, purpose, attempt, external_id, mode, method, offer, state, requested_at, updated_at) VALUES ('lbl-w', NULL, 'test', 1, 'SAYLESS-ESSAI-W', 'sandbox', 'home', 'MONR-DomicileFrance', 'created', 1, 1)`);
    await cp(join(root, 'backend/migrations/0013_boxtal_corrections.sql'), join(folder, '0013_boxtal_corrections.sql'));
    await run(['migrations', 'apply', 'DB']);
    const query = `SELECT (SELECT COUNT(*) FROM d1_migrations) AS migrations, (SELECT value FROM settings WHERE key = 'boxtal_mode') AS mode, rev, incident_seq FROM shipping_labels`;
    const state = await sql(query);
    assert.deepEqual(state, [{ migrations: 13, mode: 'off', rev: 0, incident_seq: 0 }]);
    await run(['migrations', 'apply', 'DB']);
    assert.deepEqual(await sql(query), state);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
