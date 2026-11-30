// Contre-audit indépendant Work : assertions complémentaires, aucun réseau réel.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
import { startDatabases, stopDatabases, emptyDatabase, migrate, T0 } from '../backend/helpers.mjs';
import { studio } from '../backend/studio-helpers.mjs';
import { sandbox, purchases } from './boxtal-review-helpers.mjs';
import { keys, device, ENDPOINT } from './push-review-helpers.mjs';
import { vapidAuthorization } from '../../backend/src/push.mjs';
import { dumpDatabase, restoreDatabase, sealBackup, openBackup } from '../../backend/src/backup.mjs';
import { verifyBoxtalSignature, createBoxtal } from '../../backend/src/boxtal.mjs';
import { BX } from '../backend/boxtal-sim.mjs';
import { runScheduled } from '../../backend/src/routes.mjs';

before(startDatabases);
after(stopDatabases);

test('BX-A1 réponses D1 perdues avant/après appel fournisseur, huit reprises concurrentes : aucun double achat', async (t) => {
  const b = await sandbox(); const id = await b.order();
  b.env.DB.state.loseResponseWhen = (sqls) => sqls.some((s) => s.includes('INSERT INTO shipping_labels'));
  assert.equal((await b.create(id)).status, 503);
  assert.equal(purchases(b), 0, 'réservation D1 persistée, appel fournisseur jamais lancé');
  assert.equal((await b.label(id)).state, 'requesting');
  assert.equal((await b.create(id)).body.result, 'in_progress');
  b.clock.t += 180; await runScheduled(b.env, { deps: b.deps });
  assert.equal((await b.label(id)).state, 'uncertain'); assert.equal(purchases(b), 0);
  const other = await b.order(2);
  b.env.DB.state.loseResponseWhen = (sqls) => sqls.some((s) => s.includes('UPDATE shipping_labels SET state = ?, boxtal_id = ?'));
  assert.equal((await b.create(other)).status, 503);
  assert.equal((await b.label(other)).state, 'created'); assert.equal(purchases(b), 1);
  await b.stepUp(b.auth);
  const retries = await Promise.all(Array.from({ length: 8 }, () => b.call('POST', '/api/admin/orders/' + other + '/label', {})));
  assert.ok(retries.every((r) => r.status === 200 && r.body.result === 'already_created'));
  assert.equal(purchases(b), 1); assert.equal(b.sim.purchases, 1);
  t.diagnostic('Perte après les deux commits D1 ; huit reprises ; une seule création chez le fournisseur simulé.');
});

test('BX-A2 HMAC indépendant OpenSSL sur UTF-8 brut et webhook concurrent idempotent', async () => {
  const b = await sandbox(); const id = await b.order(); await b.create(id); const label = await b.label(id);
  const event = b.event(label, 'SHIPPED'); const raw = JSON.stringify({ ...event, audit: 'étiquette — à réception' }, null, 2);
  const sig = createHmac('sha256', BX.BOXTAL_WEBHOOK_SECRET).update(Buffer.from(raw)).digest();
  for (const header of [sig.toString('hex'), sig.toString('base64'), 'sha256=' + sig.toString('hex').toUpperCase()]) {
    assert.equal(await verifyBoxtalSignature(Buffer.from(raw), header, BX.BOXTAL_WEBHOOK_SECRET), true);
  }
  assert.equal(await verifyBoxtalSignature(Buffer.from(raw + ' '), sig.toString('hex'), BX.BOXTAL_WEBHOOK_SECRET), false);
  assert.equal((await b.hook(event, { signature: '0'.repeat(64) })).status, 401);
  const responses = await Promise.all(Array.from({ length: 8 }, () => b.hook(event, { raw })));
  assert.ok(responses.every((r) => r.status === 200));
  assert.equal(await b.count('SELECT COUNT(*) FROM boxtal_events'), 1);
  assert.equal(await b.count("SELECT COUNT(*) FROM order_events WHERE kind = 'shipped'"), 1);
  assert.equal(await b.count("SELECT COUNT(*) FROM notifications WHERE kind = 'parcel_shipped'"), 1);
});

test('BX-A3 0012 : toutes lignes antérieures conservées, passkey utilisable, sauvegarde chiffrée restaurable', async () => {
  const b = await studio(); const old = await emptyDatabase();
  const files = (await readdir(new URL('../../backend/migrations/', import.meta.url))).filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < '0012').sort();
  await migrate(old, files); b.real = old; b.env.DB = old;
  const { auth, res } = await b.enroll(); assert.equal(res.status, 200);
  Object.assign(b.env, await keys()); await device(old, T0);
  await old.prepare('UPDATE push_subscriptions SET failures = 176, received_at = ?').bind(T0).run();
  await vapidAuthorization(b.env, ENDPOINT, T0);
  const tokenBefore = await b.rows('SELECT * FROM vapid_tokens');
  const snapshot = await dumpDatabase(old); const secretsBefore = { ...b.env };
  await migrate(old, ['0012_boxtal_sandbox.sql']);
  const migrated = await dumpDatabase(old);
  for (const [name, rows] of Object.entries(snapshot.tables)) {
    const oldKeys = new Set(rows.map((r) => r.key));
    assert.deepEqual(name === 'settings' ? migrated.tables[name].filter((r) => oldKeys.has(r.key)) : migrated.tables[name], rows, name);
  }
  assert.deepEqual(await b.rows('SELECT * FROM vapid_tokens'), tokenBefore, 'jeton VAPID existant intact en base');
  assert.deepEqual(b.env, secretsBefore, 'aucune rotation ni suppression des secrets');
  assert.equal((await b.stepUp(auth)).status, 200);
  assert.equal(await b.count("SELECT value FROM settings WHERE key = 'boxtal_mode'"), 'off');
  const dump = await dumpDatabase(old);
  const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  const sealed = await sealBackup(dump, await crypto.subtle.exportKey('jwk', pair.publicKey), T0);
  const opened = await openBackup(sealed, await crypto.subtle.exportKey('jwk', pair.privateKey));
  const restored = await emptyDatabase(); assert.deepEqual(await restoreDatabase(restored, opened.dump ?? opened), []);
  assert.deepEqual((await dumpDatabase(restored)).tables, dump.tables);
  b.real = restored; b.env.DB = restored; b.forget();
  assert.equal((await b.login(auth)).status, 200, 'même passkey logicielle après restauration');
  assert.equal(await b.count('SELECT COUNT(*) FROM recovery_codes'), 10);
  assert.equal(await b.count('SELECT failures FROM push_subscriptions'), 176);
  assert.equal(await b.count('SELECT COUNT(*) FROM vapid_tokens'), 0, 'cache exclu de la sauvegarde');
});

test('BX-A4 0012 interrompue : rollback de tout le lot, aucune demi-migration', async () => {
  const db = await emptyDatabase();
  const files = (await readdir(new URL('../../backend/migrations/', import.meta.url))).filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < '0012').sort();
  await migrate(db, files);
  await db.prepare('CREATE TABLE boxtal_events (collision TEXT)').run();
  const before = await dumpDatabase(db);
  await assert.rejects(migrate(db, ['0012_boxtal_sandbox.sql']));
  assert.deepEqual(await dumpDatabase(db), before);
});

test('BX-A5 client exclusivement Sandbox : routes, Basic et absence de clé dans les URL et erreurs', async () => {
  const requests = [];
  const client = createBoxtal(BX, { transport: async (url, init) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({ content: [] }), { status: 200 });
  } });
  await client.parcelPoints({ offer: 'CHRP-Chrono2ShopDirect', postcode: '75011' });
  await client.check(); await client.subscriptions(); await client.tracking('REF-TEST'); await client.documents('REF-TEST');
  for (const { url, init } of requests) {
    assert.equal(new URL(url).origin, 'https://api.boxtal.build');
    assert.equal(init.headers.Authorization, 'Basic ' + Buffer.from(BX.BOXTAL_SANDBOX_ACCESS_KEY + ':' + BX.BOXTAL_SANDBOX_SECRET_KEY).toString('base64'));
    assert.equal(url.includes(BX.BOXTAL_SANDBOX_ACCESS_KEY) || url.includes(BX.BOXTAL_SANDBOX_SECRET_KEY), false);
  }
  const config = await readFile(new URL('../../scripts/test-env.mjs', import.meta.url), 'utf8');
  assert.ok(config.includes('BOXTAL_SANDBOX_ACCESS_KEY') && config.includes('BOXTAL_SANDBOX_SECRET_KEY'));
  assert.ok(!config.includes('BOXTAL_PRODUCTION_SECRET_KEY'));
});
