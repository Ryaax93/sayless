// Contrôles indépendants du second audit. D1 locale ; aucune donnée ni dépense réelle.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { startDatabases, stopDatabases, emptyDatabase, migrate, T0, bounded, engineGate } from '../backend/helpers.mjs';
import { studio } from '../backend/studio-helpers.mjs';
import { sandbox } from './boxtal-review-helpers.mjs';
import { keys, device, ENDPOINT } from './push-review-helpers.mjs';
import { vapidAuthorization } from '../../backend/src/push.mjs';
import { dumpDatabase, restoreDatabase, sealBackup, openBackup } from '../../backend/src/backup.mjs';

before(startDatabases);
after(stopDatabases);

const before13 = async () => (await readdir(new URL('../../backend/migrations/', import.meta.url)))
  .filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < '0013').sort();

test('BX2-A1 migration 0013 : données, configuration déjà Sandbox, passkey, VAPID et sauvegarde préservés', async (t) => {
  const b = await studio();
  const old = await emptyDatabase();
  await migrate(old, await before13());
  b.real = old;
  b.env.DB = old;
  const { auth, res } = await b.enroll();
  assert.equal(res.status, 200);
  Object.assign(b.env, await keys());
  await device(old, T0);
  await old.batch([
    old.prepare("UPDATE settings SET value = 'sandbox' WHERE key = 'boxtal_mode'"),
    old.prepare('UPDATE push_subscriptions SET failures = 176, received_at = ?').bind(T0),
    old.prepare(`INSERT INTO shipping_labels (id, purpose, attempt, external_id, mode, method, offer, state, requested_at, updated_at)
      VALUES ('audit-13', 'test', 1, 'AUDIT-13-FICTIF', 'sandbox', 'home', 'MONR-DomicileFrance', 'created', 1, 2)`),
    old.prepare("INSERT INTO boxtal_events (id, type, label_id, received_at, result) VALUES ('evt-audit-13', 'DOCUMENT_CREATED', 'audit-13', 3, 'applied')"),
  ]);
  await vapidAuthorization(b.env, ENDPOINT, T0);
  const vapidBefore = await b.rows('SELECT * FROM vapid_tokens');
  const secretsBefore = { ...b.env };
  const before = await dumpDatabase(old);
  await migrate(old, ['0013_boxtal_corrections.sql']);
  const after = await dumpDatabase(old);
  for (const [table, rows] of Object.entries(before.tables)) {
    const columns = Object.keys(rows[0] ?? {});
    assert.deepEqual(after.tables[table].map((row) => Object.fromEntries(columns.map((c) => [c, row[c]]))), rows, table);
  }
  assert.deepEqual(await b.rows('SELECT * FROM vapid_tokens'), vapidBefore);
  assert.deepEqual(b.env, secretsBefore);
  assert.equal(await b.count("SELECT value FROM settings WHERE key = 'boxtal_mode'"), 'sandbox', 'la migration préserve le mode existant : elle ne coupe pas un Sandbox actif');
  assert.equal((await b.stepUp(auth)).status, 200);
  const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  const snapshot = await dumpDatabase(old);
  const sealed = await sealBackup(snapshot, await crypto.subtle.exportKey('jwk', pair.publicKey), T0);
  const opened = await openBackup(sealed, await crypto.subtle.exportKey('jwk', pair.privateKey));
  const restored = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(restored, opened.dump ?? opened), []);
  assert.deepEqual((await dumpDatabase(restored)).tables, snapshot.tables);
  b.real = restored;
  b.env.DB = restored;
  b.forget();
  assert.equal((await b.login(auth)).status, 200);
  assert.equal(await b.count('SELECT COUNT(*) FROM recovery_codes'), 10);
  assert.equal(await b.count('SELECT failures FROM push_subscriptions'), 176);
  t.diagnostic('0013 : colonnes historiques identiques ; mode Sandbox conservé ; authentificateur logiciel encore utilisable ; sauvegarde chiffrée restaurée. Ce test ne valide pas Face ID physique.');
});

test('BX2-A2 migration 0013 : échec sur la dernière table, aucune colonne partiellement ajoutée', async () => {
  const db = await emptyDatabase();
  await migrate(db, await before13());
  await db.prepare('CREATE TABLE boxtal_subscriptions (collision TEXT)').run();
  const before = await dumpDatabase(db);
  await assert.rejects(migrate(db, ['0013_boxtal_corrections.sql']));
  assert.deepEqual(await dumpDatabase(db), before);
});

test('BX2-A3 limiteur D1 : concurrence réelle, aucun retry, erreur inchangée et libération après échec', async (t) => {
  let calls = 0, active = 0, peak = 0;
  const failure = new Error('panne indépendante attendue');
  const execute = async () => {
    const id = ++calls;
    peak = Math.max(peak, ++active);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      if (id === 7) throw failure;
      return { id };
    } finally { active -= 1; }
  };
  const statement = { bind() { return this; }, first: execute, all: execute, run: execute, raw: execute };
  const db = bounded({ prepare: () => statement, batch: execute, exec: execute });
  const methods = ['first', 'all', 'run', 'raw', 'batch', 'exec'];
  const results = await Promise.allSettled(Array.from({ length: 64 }, (_, i) => {
    const method = methods[i % methods.length];
    return method === 'batch' ? db.batch([db.prepare('SELECT 1')]) : method === 'exec' ? db.exec('SELECT 1') : db.prepare('SELECT ?').bind(i)[method]();
  }));
  assert.equal(calls, 64, 'aucune relance cachée');
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 63);
  assert.equal(results.find((x) => x.status === 'rejected').reason, failure);
  const gate = engineGate();
  assert.equal(peak, gate.slots === 'illimité' ? 64 : Math.min(64, gate.slots));
  assert.deepEqual([gate.active, gate.queued, active], [0, 0, 0]);
  t.diagnostic(JSON.stringify({ calls, failed: 1, peak, slots: gate.slots, active: gate.active, queued: gate.queued }));
});

test('BX2-A4 événements document/suivi concurrents : historique, e-mail et notifications uniques', async (t) => {
  const b = await sandbox();
  b.env.RESEND_API_KEY = 'fixture';
  b.env.EMAIL_FROM = 'SAYLESS <audit@example.invalid>';
  const id = await b.order();
  assert.equal((await b.create(id)).body.result, 'created');
  const label = await b.label(id);
  const tracking = b.event(label, 'SHIPPED', 'audit-second-shipped');
  const document = { id: 'audit-second-document', type: 'DOCUMENT_CREATED', shippingOrderId: label.boxtal_id,
    shipmentExternalId: label.external_id, payload: { documents: [{ type: 'LABEL' }] } };
  const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => b.hook(i % 2 ? tracking : document)));
  assert.ok(responses.every((r) => r.status === 200), JSON.stringify(responses));
  assert.equal(await b.count('SELECT COUNT(*) FROM boxtal_events'), 2);
  for (const kind of ['label_ready', 'parcel_shipped']) assert.equal(await b.count('SELECT COUNT(*) FROM notifications WHERE kind = ?', kind), 1, kind);
  assert.equal(await b.count("SELECT COUNT(*) FROM order_events WHERE kind = 'shipped'"), 1);
  assert.equal(await b.count("SELECT COUNT(*) FROM mail_intents WHERE kind = 'order_shipped'"), 1);
  const delivered = b.event(await b.label(id), 'DELIVERED', 'audit-second-delivered');
  assert.equal((await b.hook(delivered)).status, 200);
  assert.equal((await b.hook({ ...tracking, id: 'audit-second-old-renamed' })).status, 200);
  const final = await b.label(id);
  assert.deepEqual([final.tracking_status, final.final], ['DELIVERED', 1]);
  t.diagnostic('12 webhooks simultanés : deux identités, une notification par effet, un e-mail expédié ; ancien statut ignoré après livraison.');
});
