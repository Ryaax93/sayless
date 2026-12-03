// Troisième contre-audit Work, exclusivement f4440d6. Critères de sécurité attendus.
// Aucun appel externe : D1 local réel, transports Boxtal/Stripe et vues KV contrôlés.
// Les 22 contrôles précédents restent strictement inchangés.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startDatabases, stopDatabases, emptyDatabase, downable, createKV, event } from '../backend/helpers.mjs';
import { sandbox, CUSTOMER } from './boxtal-review-helpers.mjs';
import { dumpDatabase, restoreDatabase } from '../../backend/src/backup.mjs';

before(startDatabases);
after(stopDatabases);

const SUB = '/shipping/v3.1/subscription';
const ORDER = '/shipping/v3.1/shipping-order';
const use = (b, db) => { b.real = db; b.env.DB = downable(db); };

// Même modèle que BC12 : remplacement de D1 par son image ancienne, sans appeler
// restoreDatabase (Time Travel ne pose pas les retenues métier de cette fonction).
async function rewind(dump) {
  const db = await emptyDatabase();
  await db.batch(dump.objects.filter((o) => o.type === 'table').map((o) => db.prepare(o.sql)));
  for (const [name, rows] of Object.entries(dump.tables)) {
    if (!rows.length) continue;
    await db.batch(rows.map((row) => {
      const cols = Object.keys(row);
      return db.prepare(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...cols.map((c) => row[c]));
    }));
  }
  const rest = dump.objects.filter((o) => o.type !== 'table');
  if (rest.length) await db.batch(rest.map((o) => db.prepare(o.sql)));
  return db;
}

test('BX3-R1 une absence KV périmée ne doit pas autoriser un second achat après restauration et rejeu Stripe', { timeout: 30000 }, async (t) => {
  const b = await sandbox();
  b.env.ENVIRONMENT = 'staging'; // registre obligatoire, comme Cloudflare TEST
  const kv = createKV();
  b.env.BACKUPS = kv;
  const snapshot = await dumpDatabase(b.real);
  assert.equal(snapshot.tables.orders.length, 0);
  const sid = b.stripe.linkSession('m', 7500, CUSTOMER);
  b.stripe.sessions.get(sid).shipping_details = { name: CUSTOMER.name, address: CUSTOMER.address };
  const sale = event('checkout.session.completed', sid);
  assert.equal(await b.webhook(sale), 200);
  const first = await b.count('SELECT id FROM orders WHERE stripe_session_id = ?', sid);
  assert.equal((await b.create(first)).body.result, 'created');
  assert.equal(b.sim.purchases, 1);
  assert.ok(await kv.get(`ledger/sale/${sid}`));

  const restored = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(restored, snapshot, { now: b.clock.now() }), []);
  use(b, restored);
  assert.equal(await b.webhook(sale), 200);
  const again = await b.count('SELECT id FROM orders WHERE stripe_session_id = ?', sid);
  assert.notEqual(again, first);
  // Autre point de présence : la clé vente a été lue absente avant l'écriture et
  // son cache négatif n'a pas encore été invalidé. La nouvelle clé commande est
  // réellement absente. Les écritures continuent à atteindre le stockage central.
  let staleReads = 0;
  b.env.BACKUPS = { ...kv, get: async (key) => {
    if (key === `ledger/sale/${sid}`) { staleReads += 1; return null; }
    return kv.get(key);
  } };
  b.clock.t += 2; // aucun dépassement simulé de la limite d'une écriture/seconde
  const retry = await b.create(again);
  t.diagnostic(JSON.stringify({ result: retry.body.result, staleReads, providerPurchases: b.sim.purchases,
    restoreHolds: await b.count('SELECT COUNT(*) FROM shipping_restore_holds') }));
  assert.equal(staleReads, 1, 'seule la lecture du registre vente a été rendue périmée');
  assert.equal(b.sim.purchases, 1, 'une absence KV éventuellement cohérente ne constitue pas une preuve d’absence d’achat');
});

test('BX3-R2 une décision tardive ne doit pas écraser le registre d’une tentative plus récente', { timeout: 30000 }, async (t) => {
  const b = await sandbox();
  b.env.ENVIRONMENT = 'staging';
  const kv = createKV();
  b.env.BACKUPS = kv;
  const id = await b.order();
  // Transport interrompu AVANT toute création chez le fournisseur : la décision
  // humaine « absent » est correcte, elle ne nie aucun achat réellement effectué.
  b.sim.fail('POST', ORDER, 'network');
  const initial = await b.create(id);
  assert.equal(initial.body.result, 'uncertain');
  assert.equal(b.sim.purchases, 0);
  const old = await b.label(id);
  let reached, release;
  const paused = new Promise((resolve) => { reached = resolve; });
  const resume = new Promise((resolve) => { release = resolve; });
  let once = false;
  b.env.BACKUPS = { ...kv, put: async (key, value, options) => {
    if (!once && JSON.parse(value).label === old.id) {
      once = true; reached(); await resume;
    }
    return kv.put(key, value, options);
  } };
  b.clock.t += 2;
  const deciding = b.sensitive(`/api/admin/orders/${id}/label-decision`, { decision: 'absent' });
  let snapshot, latest, created;
  try {
    await paused;
    assert.equal((await b.label(id)).state, 'failed');
    snapshot = await dumpDatabase(b.real);
    b.clock.t += 2;
    created = await b.create(id);
    assert.equal(created.body.result, 'created');
    latest = await b.label(id);
    assert.equal(JSON.parse(await kv.get(`ledger/label/${id}`)).label, latest.id);
    b.clock.t += 2;
  } finally { release(); }
  assert.equal((await deciding).status, 200);
  const noted = JSON.parse(await kv.get(`ledger/label/${id}`));
  // Même après propagation complète et sans erreur KV, l'ancienne décision a pu
  // remplacer la preuve. Retour D1 à la copie « absent », puis nouvelle demande.
  b.clock.t += 180; // attendre plus de deux minutes ne répare pas une preuve écrasée
  use(b, await rewind(snapshot));
  b.env.BACKUPS = kv;
  b.clock.t += 2;
  const retry = await b.create(id);
  t.diagnostic(JSON.stringify({ ledgerPointsToOlderAttempt: noted.label === old.id,
    ledgerPointsToLatestAttempt: noted.label === latest.id, result: retry.body.result,
    providerPurchases: b.sim.purchases }));
  assert.equal(b.sim.purchases, 1, 'le registre doit conserver la preuve du premier achat après une écriture tardive et un retour D1');
});

test('BX3-R3 une liste en retard ne doit pas recréer des abonnements déjà confirmés', { timeout: 30000 }, async (t) => {
  const b = await sandbox();
  const first = await b.sensitive('/api/admin/shipping/subscribe');
  assert.deepEqual([first.status, first.body.created], [200, 2]);
  const ids = b.sim.subscriptions.map((s) => s.id);
  assert.equal(await b.count(`SELECT COUNT(*) FROM boxtal_subscriptions WHERE state = 'active' AND boxtal_id IS NOT NULL AND attempt_id IS NULL`), 2);
  const transport = b.deps.transport;
  let staleLists = 0;
  b.deps.transport = async (url, init) => {
    const res = await transport(url, init);
    if (init.method === 'GET' && new URL(url).pathname === SUB) {
      staleLists += 1;
      const body = await res.json();
      return new Response(JSON.stringify({ ...body, content: [] }), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }
    return res;
  };
  // Ni perte du premier résultat, ni expiration de bail, ni confirmation d'absence.
  const retry = await b.sensitive('/api/admin/shipping/subscribe');
  t.diagnostic(JSON.stringify({ status: retry.status, created: retry.body.created, staleLists,
    originalIdsStillPresent: ids.every((id) => b.sim.subscriptions.some((s) => s.id === id)),
    remoteSubscriptions: b.sim.subscriptions.length }));
  assert.equal(staleLists, 2);
  assert.equal(b.sim.subscriptions.length, 2, 'une preuve locale de création confirmée doit empêcher un nouveau POST sur une liste momentanément vide');
});
