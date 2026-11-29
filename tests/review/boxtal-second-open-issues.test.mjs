// Second contre-audit Work — critères indépendants, sans achat ni appel externe.
// Les dix anciens critères BX-R et leurs six contrôles d'intégrité restent inchangés.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startDatabases, stopDatabases, emptyDatabase, downable, event } from '../backend/helpers.mjs';
import { sandbox, purchases, CUSTOMER } from './boxtal-review-helpers.mjs';
import { dumpDatabase, restoreDatabase } from '../../backend/src/backup.mjs';

before(startDatabases);
after(stopDatabases);

test('BX2-R1 restauration avant paiement : le rejeu Stripe ne doit pas permettre un deuxième bordereau', async (t) => {
  const b = await sandbox();
  const checkout = await b.checkout('TEST-M', '10.66.0.1');
  assert.equal(checkout.status, 200);
  const id = await b.count('SELECT id FROM orders WHERE stripe_session_id = ?', checkout.sid);
  assert.equal(await b.count('SELECT status FROM orders WHERE id = ?', id), 'pending');
  const snapshot = await dumpDatabase(b.real);
  b.stripe.pay(checkout.sid, { customer: CUSTOMER });
  const paid = event('checkout.session.completed', checkout.sid);
  assert.equal(await b.webhook(paid), 200);
  assert.equal((await b.create(id)).body.result, 'created');
  assert.equal(purchases(b), 1);

  const restored = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(restored, snapshot, { createdAt: b.clock.now() }), []);
  b.real = restored;
  b.env.DB = downable(restored);
  assert.equal(await b.webhook(paid), 200); // événement réel déjà appliqué après la copie, désormais rejoué
  assert.equal(await b.count('SELECT status FROM orders WHERE id = ?', id), 'paid');
  const retry = await b.create(id);
  t.diagnostic(JSON.stringify({ snapshotStatus: 'pending', replayedStatus: 'paid', result: retry.body.result,
    purchaseRequests: purchases(b), providerPurchases: b.sim.purchases }));
  assert.equal(purchases(b), 1, 'toute commande restaurée doit être rapprochée avant un achat, même payée après la copie');
});

test('BX2-R2 bail expiré : une ancienne invocation ne doit pas créer après reprise par un autre appareil', { timeout: 30000 }, async (t) => {
  const b = await sandbox();
  assert.equal((await b.stepUp(b.auth)).status, 200);
  const original = b.env.DB;
  let reads = 0;
  let claims = 0;
  let release, signalPaused;
  const resumed = new Promise((resolve) => { release = resolve; });
  const paused = new Promise((resolve) => { signalPaused = resolve; });
  // Horloge contrôlée : une lecture de 25 s puis deux prises de bail de 20 s chacune.
  // Chaque opération reste sous les 30 s D1 ; leur cumul dépasse le bail de 60 s,
  // calculé à partir d'une heure capturée AVANT ces appels. Pas d'attente murale.
  // Pause après relecture D1 et de la liste distante, sans changer leurs résultats.
  const wrap = (stmt, sql) => new Proxy(stmt, { get(target, name) {
    if (name === 'bind') return (...args) => wrap(target.bind(...args), sql);
    if (name === 'first') return async (...args) => {
      const result = await target.first(...args);
      if (sql.startsWith('INSERT INTO boxtal_subscriptions') && sql.includes('RETURNING lease_owner') && ++claims <= 2) b.clock.t += 20;
      return result;
    };
    if (name === 'all') return async (...args) => {
      const result = await target.all(...args);
      if (sql === 'SELECT * FROM boxtal_subscriptions WHERE app_fp = ? AND callback_url = ?') {
        reads += 1;
        if (reads === 1) b.clock.t += 25;
        if (reads === 2) {
          signalPaused();
          await resumed;
        }
      }
      return result;
    };
    const value = Reflect.get(target, name);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  b.env.DB = new Proxy(original, { get(target, name) {
    if (name === 'prepare') return (sql) => wrap(target.prepare(sql), sql);
    const value = Reflect.get(target, name);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const first = b.call('POST', '/api/admin/shipping/subscribe', {});
  let second;
  try {
    await paused;
    second = await b.call('POST', '/api/admin/shipping/subscribe', {});
    assert.equal(second.status, 200);
    assert.equal(b.sim.subscriptions.length, 2);
  } finally {
    release();
  }
  const late = await first;
  t.diagnostic(JSON.stringify({ statuses: [late.status, second.status],
    remoteSubscriptions: b.sim.subscriptions.length,
    databaseSubscriptions: await b.count('SELECT COUNT(*) FROM boxtal_subscriptions') }));
  assert.equal(b.sim.subscriptions.length, 2, 'le jeton de bail périmé doit interdire tout POST et tout faux succès');
});
