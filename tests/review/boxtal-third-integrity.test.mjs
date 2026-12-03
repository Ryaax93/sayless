// Troisième audit Work : contrôles indépendants supplémentaires sur f4440d6.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDatabases, stopDatabases, emptyDatabase, migrate, createKV, T0 } from '../backend/helpers.mjs';
import { studio } from '../backend/studio-helpers.mjs';
import { sandbox } from './boxtal-review-helpers.mjs';
import { keys, device, ENDPOINT } from './push-review-helpers.mjs';
import { vapidAuthorization } from '../../backend/src/push.mjs';
import { dumpDatabase, restoreDatabase, sealBackup, openBackup, maybeDailyBackup, listBackups } from '../../backend/src/backup.mjs';
import { runScheduled } from '../../backend/src/routes.mjs';

before(startDatabases);
after(stopDatabases);

test('BX3-A1 migration 0014 : données anciennes, sessions, passkey, push, VAPID et copie chiffrée conservés', async (t) => {
  const b = await studio();
  const old = await emptyDatabase();
  const files = (await readdir(new URL('../../backend/migrations/', import.meta.url))).filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < '0014').sort();
  await migrate(old, files);
  b.real = old; b.env.DB = old;
  const { auth, res } = await b.enroll();
  assert.equal(res.status, 200);
  Object.assign(b.env, await keys());
  await device(old, T0);
  await old.batch([
    old.prepare("UPDATE settings SET value = 'sandbox' WHERE key = 'boxtal_mode'"),
    old.prepare('UPDATE push_subscriptions SET failures = 176, received_at = ?').bind(T0),
    old.prepare(`INSERT INTO boxtal_subscriptions (app_fp, event_type, callback_url, state, boxtal_id, updated_at)
      VALUES ('fixture-app', 'DOCUMENT_CREATED', 'https://studio.test/webhooks/boxtal', 'active', 'fixture-sub', 1)`),
  ]);
  await vapidAuthorization(b.env, ENDPOINT, T0);
  const vapid = await b.rows('SELECT * FROM vapid_tokens');
  const secrets = { ...b.env };
  const snapshot = await dumpDatabase(old);
  await migrate(old, ['0014_boxtal_restauration_tentatives.sql']);
  const after = await dumpDatabase(old);
  for (const [table, rows] of Object.entries(snapshot.tables)) {
    const cols = Object.keys(rows[0] ?? {});
    assert.deepEqual(after.tables[table].map((r) => Object.fromEntries(cols.map((c) => [c, r[c]]))), rows, table);
  }
  assert.deepEqual(await b.rows('SELECT * FROM vapid_tokens'), vapid);
  assert.deepEqual(b.env, secrets);
  assert.deepEqual(after.tables.shipping_restore_holds, []);
  assert.deepEqual(after.tables.boxtal_subscriptions.map((r) => [r.attempt_id, r.attempt_at]), [[null, null]]);
  assert.equal((await b.stepUp(auth)).status, 200, 'session et passkey existantes valables après migration');
  const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  const current = await dumpDatabase(old);
  const sealed = await sealBackup(current, await crypto.subtle.exportKey('jwk', pair.publicKey), T0);
  const opened = await openBackup(sealed, await crypto.subtle.exportKey('jwk', pair.privateKey));
  const restored = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(restored, opened.dump ?? opened), []);
  assert.deepEqual((await dumpDatabase(restored)).tables, current.tables);
  b.real = restored; b.env.DB = restored;
  b.forget();
  assert.equal((await b.login(auth)).status, 200);
  assert.equal(await b.count('SELECT COUNT(*) FROM recovery_codes'), 10);
  assert.equal(await b.count('SELECT failures FROM push_subscriptions'), 176);
  t.diagnostic('Authentificateur logiciel seulement : aucune nouvelle validation Face ID physique.');
});

test('BX3-A2 KV : écriture partielle, reprise sûre, puis double clic concurrent', async (t) => {
  const b = await sandbox();
  b.env.ENVIRONMENT = 'staging';
  const kv = createKV();
  let puts = 0;
  b.env.BACKUPS = { ...kv, put: async (key, value, options) => {
    puts += 1;
    if (puts === 2) throw new Error('panne KV sur la seconde clé');
    return kv.put(key, value, options);
  } };
  const id = await b.order();
  const failed = await b.create(id);
  assert.equal(failed.body.result, 'failed');
  assert.equal(failed.body.order.shipping.label.error.code, 'ledger_unavailable');
  assert.equal(b.sim.purchases, 0);
  assert.equal((await kv.list({ prefix: 'ledger/' })).keys.length, 1);
  b.env.BACKUPS = kv;
  b.clock.t += 2;
  await b.stepUp(b.auth);
  const retries = await Promise.all(Array.from({ length: 8 }, () => b.call('POST', `/api/admin/orders/${id}/label`, {})));
  assert.ok(retries.every((r) => r.status === 200), JSON.stringify(retries));
  assert.equal(b.sim.purchases, 1);
  assert.equal(await b.count(`SELECT COUNT(*) FROM shipping_labels WHERE order_id = ? AND state = 'created'`, id), 1);
  assert.equal((await kv.list({ prefix: 'ledger/' })).keys.length, 2);
  t.diagnostic('Seconde écriture KV refusée : zéro achat ; huit reprises concurrentes après rétablissement : un achat simulé.');
});

test('BX3-A3 rotation des sauvegardes : le registre ledger reste intact et absent de la liste des copies', async () => {
  const b = await sandbox();
  b.env.BACKUPS = createKV();
  const id = await b.order();
  assert.equal((await b.create(id)).body.result, 'created');
  const kv = b.env.BACKUPS;
  const ledger = await Promise.all((await kv.list({ prefix: 'ledger/' })).keys.map(async ({ name }) => [name, await kv.get(name)]));
  const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  b.env.BACKUP_PUBLIC_KEY = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.publicKey));
  for (let n = 1; n <= 35; n += 1) await kv.put(`daily/${new Date(Date.UTC(2000, 0, n)).toISOString().slice(0, 10)}`, 'fixture');
  const { ctx, deps } = b.context();
  assert.ok(await maybeDailyBackup(ctx, deps));
  assert.equal((await kv.list({ prefix: 'daily/' })).keys.length, 30);
  for (const [key, value] of ledger) assert.equal(await kv.get(key), value);
  assert.ok((await listBackups(kv)).every((entry) => entry.name.startsWith('daily/') || entry.name.startsWith('monthly/')));
});

test('BX3-A4 entrées déployées : environnements absents ou invalides refusés, confirmation protégée par réauthentification', async () => {
  const b = await sandbox();
  b.env.BACKUPS = createKV();
  const id = await b.order();
  for (const environment of [undefined, null, '', 'production', 'PRODUCTION', 'inconnu', ' ']) {
    b.env.ENVIRONMENT = environment;
    const calls = b.sim.requests.length;
    const res = await b.create(id);
    assert.deepEqual([res.status, res.body.error, res.body.reason], [503, 'not_configured', environment === 'production' ? 'production_refused' : 'environment_refused'], String(environment));
    const sub = await b.sensitive('/api/admin/shipping/subscribe', { confirm_absent: ['DOCUMENT_CREATED'] });
    assert.equal(sub.status, 503);
    assert.equal((await b.hook({ id: 'refused-event', type: 'TRACKING_CHANGED' })).status, 403);
    await runScheduled(b.env, { deps: b.deps });
    assert.equal(b.sim.requests.length, calls);
  }
  b.env.ENVIRONMENT = 'staging';
  b.clock.t += 400;
  const refused = await b.call('POST', '/api/admin/shipping/subscribe', { confirm_absent: ['DOCUMENT_CREATED'] });
  assert.deepEqual([refused.status, refused.body.error], [403, 'stepup_required']);
  assert.equal(b.sim.subscriptions.length, 0);
});

test('BX3-A5 .gitattributes : extraction autocrlf=true identique au dépôt, textes LF et binaires inchangés', async (t) => {
  const exec = promisify(execFile);
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const temp = await mkdtemp(join(tmpdir(), 'sayless-eol-audit-'));
  try {
    await exec('git', ['-c', 'core.autocrlf=true', 'checkout-index', '--all', `--prefix=${temp}/`], { cwd: root });
    const { stdout } = await exec('git', ['ls-files', '-z'], { cwd: root });
    let text = 0, binary = 0;
    for (const path of stdout.split('\0').filter(Boolean)) {
      const source = await readFile(join(root, path));
      const extracted = await readFile(join(temp, path));
      assert.deepEqual(extracted, source, path);
      if (/\.(png|jpe?g|webp|gif|ico|ttf|otf|woff2?|pdf|zip)$/i.test(path) || source.includes(0)) binary += 1;
      else { text += 1; assert.ok(!extracted.includes(Buffer.from('\r\n')), path); }
    }
    t.diagnostic(JSON.stringify({ identicalTextFiles: text, identicalBinaryFiles: binary, crlfTextFiles: 0 }));
  } finally { await rm(temp, { recursive: true, force: true }); }
});
