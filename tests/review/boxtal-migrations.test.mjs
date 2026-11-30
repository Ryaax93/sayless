// Migrations avec le vrai CLI Wrangler, exclusivement --local, identifiant fictif.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, cp, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

test('BX-A6 Wrangler 0011 peuplée vers 0012, douze migrations, seconde application sans effet', async () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'sayless-boxtal-audit-'));
  const migrations = join(dir, 'migrations'); const config = join(dir, 'wrangler.json');
  await mkdir(migrations);
  await writeFile(config, JSON.stringify({ name: 'sayless-audit-local', compatibility_date: '2026-05-15',
    d1_databases: [{ binding: 'DB', database_name: 'sayless-audit-local', database_id: '11111111-2222-4333-8444-555555555555', migrations_dir: migrations }] }));
  const run = (args) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [join(root, 'node_modules/wrangler/bin/wrangler.js'), 'd1', ...args, '--local', '-c', config, '--persist-to', join(dir, 'state')],
      { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => { try { assert.equal(code, 0, out + err); resolve(out); } catch (e) { reject(e); } });
  });
  const apply = () => run(['migrations', 'apply', 'DB']);
  const sql = async (query) => JSON.parse(await run(['execute', 'DB', '--json', '--command', query]))[0].results;
  try {
    for (const n of (await readdir(join(root, 'backend/migrations'))).filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < '0012')) {
      await cp(join(root, 'backend/migrations', n), join(migrations, n));
    }
    await apply();
    await sql("INSERT INTO push_subscriptions (endpoint,p256dh,auth,label,created_at,failures,received_at) VALUES ('https://web.push.apple.com/recette','cle-recette','auth-recette','iPhone recette',1800000000,176,1800000001)");
    const query = "SELECT failures,received_at,(SELECT COUNT(*) FROM d1_migrations) AS migrations,(SELECT value FROM settings WHERE key='boxtal_mode') AS mode FROM push_subscriptions";
    await cp(join(root, 'backend/migrations/0012_boxtal_sandbox.sql'), join(migrations, '0012_boxtal_sandbox.sql'));
    await apply();
    const before = await sql(query);
    assert.deepEqual(before, [{ failures: 176, received_at: 1800000001, migrations: 12, mode: 'off' }]);
    await apply(); assert.deepEqual(await sql(query), before);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
