// Critères de correction : volontairement rouges tant que le défaut décrit subsiste.
// Aucun ancien test/fixture/assertion modifié. Aucun achat ni appel externe.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startDatabases, stopDatabases, emptyDatabase, downable } from '../backend/helpers.mjs';
import { sandbox, purchases } from './boxtal-review-helpers.mjs';
import { parseQuote } from '../../backend/src/boxtal.mjs';
import { dumpDatabase, restoreDatabase } from '../../backend/src/backup.mjs';

before(startDatabases);
after(stopDatabases);

test('BX-R1 webhook Sandbox interdit en production, même signé et sur une référence connue', async (t) => {
  const b = await sandbox(); const id = await b.order(); await b.create(id);
  const label = await b.label(id);
  const result = await b.hook(b.event(label, 'DELIVERED'), { env: { ...b.env, ENVIRONMENT: 'production' } });
  const events = await b.count("SELECT COUNT(*) FROM order_events WHERE kind = 'delivered'");
  t.diagnostic(JSON.stringify({ status: result.status, deliveredEvents: events }));
  assert.equal(events, 0, 'un événement Sandbox ne doit jamais modifier une base déclarée production');
  assert.ok(result.status >= 400);
});

test('BX-R2a notification bordereau prêt reprise après panne D1 entre état et notification', async (t) => {
  const b = await sandbox(); const id = await b.order(); await b.create(id);
  const label = await b.label(id);
  const event = { id: 'audit-document-d1', type: 'DOCUMENT_CREATED', shippingOrderId: label.boxtal_id,
    shipmentExternalId: label.external_id, payload: { documents: [{ type: 'LABEL' }] } };
  b.env.DB.state.failWhen = (sql) => sql.includes('INSERT INTO notifications');
  assert.equal((await b.hook(event)).status, 500);
  b.env.DB.state.failWhen = null;
  assert.equal(await b.count('SELECT COUNT(*) FROM boxtal_events'), 0);
  assert.equal((await b.hook(event)).status, 200);
  assert.equal((await b.hook(event)).body.duplicate, true);
  const count = await b.count("SELECT COUNT(*) FROM notifications WHERE kind = 'label_ready'");
  t.diagnostic(JSON.stringify({ events: await b.count('SELECT COUNT(*) FROM boxtal_events'), readyNotifications: count }));
  assert.equal(count, 1, 'la notification manquée doit être rattrapée exactement une fois');
});

test('BX-R2b notification de récupération reprise après panne D1, sans rachat', async (t) => {
  const b = await sandbox(); const id = await b.order(); b.sim.loseCreate = true;
  assert.equal((await b.create(id)).body.result, 'uncertain'); b.sim.loseCreate = false;
  const label = await b.label(id); const ref = [...b.sim.orders.keys()][0];
  const event = { id: 'audit-recovered-d1', type: 'DOCUMENT_CREATED', shippingOrderId: ref,
    shipmentExternalId: label.external_id, payload: { documents: [] } };
  b.env.DB.state.failWhen = (sql) => sql.includes('INSERT INTO notifications');
  assert.equal((await b.hook(event)).status, 500); b.env.DB.state.failWhen = null;
  assert.equal((await b.hook(event)).status, 200);
  assert.equal((await b.label(id)).state, 'created'); assert.equal(purchases(b), 1);
  const count = await b.count("SELECT COUNT(*) FROM notifications WHERE kind = 'label_recovered'");
  t.diagnostic(JSON.stringify({ recoveredNotifications: count, purchases: purchases(b) }));
  assert.equal(count, 1, 'le renvoi doit réparer la notification perdue après rattachement');
});

test('BX-R3 suivi terminal non régressif, y compris dans shipping_labels et les actions STUDIO', async (t) => {
  const b = await sandbox(); b.env.RESEND_API_KEY = 'fixture'; b.env.EMAIL_FROM = 'SAYLESS <audit@example.invalid>';
  const id = await b.order(); await b.create(id); const label = await b.label(id);
  const older = b.event(label, 'ANNOUNCED', 'audit-old'); const newer = b.event(label, 'DELIVERED', 'audit-new');
  assert.equal((await b.hook(newer)).status, 200);
  assert.equal((await b.hook(older)).status, 200);
  const current = await b.label(id); const view = (await b.call('GET', '/api/admin/orders/' + id)).body.shipping.label;
  t.diagnostic(JSON.stringify({ status: current.tracking_status, final: current.final, cancel: view.actions.cancel,
    shipment: await b.count('SELECT tracking FROM shipments WHERE order_id = ?', id) }));
  assert.deepEqual([current.tracking_status, current.final, view.actions.cancel], ['DELIVERED', 1, false]);
});

test('BX-R4 deux appareils activant le suivi simultanément ne créent pas quatre abonnements', async (t) => {
  const b = await sandbox(); await b.stepUp(b.auth);
  const base = b.deps.transport; let readers = 0; let open;
  const bothRead = new Promise((resolve) => { open = resolve; });
  b.deps.transport = async (url, init) => {
    if (init.method === 'GET' && String(url).endsWith('/subscription')) {
      const response = await base(url, init); readers += 1; if (readers === 2) open();
      await bothRead; return response;
    }
    return base(url, init);
  };
  const replies = await Promise.all([b.call('POST', '/api/admin/shipping/subscribe', {}), b.call('POST', '/api/admin/shipping/subscribe', {})]);
  t.diagnostic(JSON.stringify({ statuses: replies.map((r) => r.status), subscriptions: b.sim.subscriptions.map((s) => s.eventType) }));
  assert.equal(b.sim.subscriptions.length, 2, 'une souscription par événement et destination, même avec deux instances');
});

const offer = (price) => '<cotation><offer><operator><code>MONR</code></operator><service><code>DomicileFrance</code></service><price>' + price + '</price></offer></cotation>';
test('BX-R5a tarif XML absent : aucune fausse marge favorable', () => {
  assert.equal(parseQuote(offer('<currency>EUR</currency>')).length, 0, 'montants absents ne valent pas zéro');
});
test('BX-R5b devise différente : aucune marge sans conversion', () => {
  assert.equal(parseQuote(offer('<currency>USD</currency><tax-exclusive>6</tax-exclusive><tax-inclusive>7.2</tax-inclusive>')).length, 0,
    'une offre non EUR ne peut être comparée directement à un tarif EUR');
});

test('BX-R6 notification d’incident stable lorsque le transporteur ne fournit pas de date', async (t) => {
  const b = await sandbox(); const id = await b.order(); await b.create(id); const label = await b.label(id);
  const event = b.event(label, 'EXCEPTION', 'audit-undated'); delete event.payload.trackings[0].trackingDateTime;
  assert.equal((await b.hook(event)).status, 200);
  b.sim.orders.get(label.boxtal_id).tracking = [];
  const transport = b.deps.transport;
  b.deps.transport = async (url, init) => String(url).endsWith('/tracking')
    ? new Response(JSON.stringify({ content: event.payload.trackings }), { status: 200 }) : transport(url, init);
  for (let i = 0; i < 2; i += 1) {
    b.clock.t += 600;
    assert.equal((await b.call('POST', '/api/admin/orders/' + id + '/label-refresh', {})).status, 200);
  }
  const count = await b.count("SELECT COUNT(*) FROM notifications WHERE kind = 'parcel_incident'");
  t.diagnostic(JSON.stringify({ identicalUndatedIncidentNotifications: count }));
  assert.equal(count, 1, 'relire le même incident sans date ne doit pas créer une alerte toutes les dix minutes');
});

test('BX-R4b souscription SUSPENDED : ne pas annoncer le suivi actif', async (t) => {
  const b = await sandbox(); const first = await b.sensitive('/api/admin/shipping/subscribe');
  assert.equal(first.body.created, 2);
  b.sim.subscriptions.forEach((s) => { s.status = 'SUSPENDED'; });
  const again = await b.sensitive('/api/admin/shipping/subscribe');
  const active = b.sim.subscriptions.filter((s) => s.status === 'ACTIVE').length;
  t.diagnostic(JSON.stringify({ status: again.status, eventsClaimed: again.body.events, active }));
  assert.ok(again.status >= 400 || active === 2, 'souscriptions suspendues : réparer ou signaler un échec, pas un faux succès');
});

test('BX-R7 restauration ancienne : empêcher un second achat avant rapprochement avec Boxtal', async (t) => {
  const b = await sandbox(); const id = await b.order();
  const snapshot = await dumpDatabase(b.real);
  assert.equal((await b.create(id)).body.result, 'created');
  const restored = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(restored, snapshot, { createdAt: b.clock.now() }), []);
  b.real = restored; b.env.DB = downable(restored);
  const retry = await b.create(id);
  t.diagnostic(JSON.stringify({ result: retry.body.result, purchases: purchases(b), providerOrders: b.sim.purchases }));
  assert.equal(b.sim.purchases, 1, 'la copie antérieure à l’achat ne doit pas autoriser un nouvel achat sans rapprochement');
});
