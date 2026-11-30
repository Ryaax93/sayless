// Corrections du second contre-audit Boxtal de Work (29 novembre 2026), cas complémentaires des deux
// critères BX2-R1 et BX2-R2 (tests/review/boxtal-second-open-issues.test.mjs, inchangés) : protocole
// de tentative des abonnements, barrière de restauration durable, registre hors base contre un
// retour arrière (Time Travel), refus par défaut sans ENVIRONMENT, migration 0014. Boxtal est SIMULÉ
// (boxtal-sim.mjs) : aucune requête réelle, aucun achat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, mkdtemp, mkdir, writeFile, cp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { PII, createKV, downable, emptyDatabase, event, migrate, startDatabases, stopDatabases } from './helpers.mjs';
import { STUDIO, studio } from './studio-helpers.mjs';
import { BX, boxtalSim } from './boxtal-sim.mjs';
import { handleOps, runScheduled } from '../../backend/src/routes.mjs';
import { boxtalSignature, createBoxtal } from '../../backend/src/boxtal.mjs';
import { RESTORE_HOLDS_TABLE, SUBSCRIPTION_LEASE, SUBSCRIPTION_QUARANTINE } from '../../backend/src/shipping.mjs';
import { dumpDatabase, restoreDatabase } from '../../backend/src/backup.mjs';

before(startDatabases);
after(stopDatabases);

const SENDER = { first_name: 'Expéditeur', last_name: 'Test', email: 'expediteur.test@example.com', phone: '06 00 00 00 01',
  street: '10 rue de l’Essai', postcode: '75011', city: 'Paris' };
const CUSTOMER = { ...PII, name: 'Cliente Fictive', email: 'cliente.fictive@example.com', phone: '+33600000002',
  address: { line1: '5 rue Imaginaire', postal_code: '75012', city: 'Paris', country: 'FR' } };
const SUB_PATH = '/shipping/v3.1/subscription';
const ORDER_PATH = '/shipping/v3.1/shipping-order';

async function sandbox() {
  const b = await studio({ 'TEST-M': 6 });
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
  b.order = async (ip = '10.81.0.1') => {
    const res = await b.buy('TEST-M', ip, { customer: CUSTOMER });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (await b.real.prepare('SELECT id FROM orders WHERE stripe_session_id = ?').bind(res.sid).first()).id;
  };
  b.label = (id) => b.real.prepare('SELECT * FROM shipping_labels WHERE order_id = ? ORDER BY attempt DESC LIMIT 1').bind(id).first();
  b.create = (id) => b.sensitive('POST', `/api/admin/orders/${id}/label`);
  b.purchases = () => b.sim.requests.filter((r) => r.method === 'POST' && r.path === ORDER_PATH).length;
  b.subPosts = () => b.sim.requests.filter((r) => r.method === 'POST' && r.path === SUB_PATH).length;
  b.use = (db) => { b.real = db; b.env.DB = downable(db); };
  return b;
}
// Retour arrière « en place » (Time Travel) : la base revient à la copie SANS passer par
// restoreDatabase, donc sans la barrière métier.
async function rewind(db, dump) {
  await db.batch(dump.objects.filter((x) => x.type === 'table').map((o) => db.prepare(o.sql)));
  for (const [name, rows] of Object.entries(dump.tables)) {
    if (!rows.length) continue;
    await db.batch(rows.map((row) => {
      const cols = Object.keys(row);
      return db.prepare(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...cols.map((c) => row[c]));
    }));
  }
  const rest = dump.objects.filter((x) => x.type !== 'table');
  if (rest.length) await db.batch(rest.map((o) => db.prepare(o.sql)));
}

test('BC10 abonnements, protocole de tentative : tentative en cours vue par un autre appareil, bail expiré pendant l’appel, réponse perdue et liste en retard, confirmation après quarantaine seulement', async () => {
  // 1. Appel de création en cours chez A : B ne crée rien (tentative enregistrée en base), même
  // après l'expiration du bail de A ; A finit sa création ; jamais plus d'un abonnement par type.
  const b = await sandbox();
  const base = b.deps.transport;
  let hold = null;
  let reached;
  const atPost = new Promise((resolve) => { reached = resolve; });
  const released = new Promise((resolve) => { hold = resolve; });
  let paused = false;
  b.deps.transport = async (url, init) => {
    if (!paused && init.method === 'POST' && new URL(url).pathname === SUB_PATH) {
      paused = true;
      reached();
      await released;
    }
    return base(url, init);
  };
  await b.stepUp(b.auth);
  const a = b.call('POST', '/api/admin/shipping/subscribe', {});
  await atPost;
  const during = await b.call('POST', '/api/admin/shipping/subscribe', {});
  assert.deepEqual([during.status, during.body.error], [409, 'subscription_in_progress']);
  assert.deepEqual(during.body.problems.map((x) => [x.event, x.code]), [['DOCUMENT_CREATED', 'in_progress'], ['TRACKING_CHANGED', 'in_progress']]);
  b.clock.t += SUBSCRIPTION_LEASE + 1; // bail de A expiré, son appel toujours en cours
  const expired = await b.call('POST', '/api/admin/shipping/subscribe', {});
  assert.equal(expired.status, 409, 'tentative en cours : jamais reprise, même bail expiré');
  assert.deepEqual(expired.body.problems.find((x) => x.event === 'DOCUMENT_CREATED').code, 'in_progress');
  hold();
  const first = await a;
  assert.equal(b.sim.subscriptions.length, 2, JSON.stringify([first.body, expired.body]));
  assert.deepEqual(b.sim.subscriptions.map((s) => s.eventType).sort(), ['DOCUMENT_CREATED', 'TRACKING_CHANGED']);
  // A a perdu le bail de TRACKING_CHANGED (repris et créé par la troisième demande) : il ne l'a pas recréé.
  assert.equal(b.subPosts(), 2);
  const settled = await b.call('POST', '/api/admin/shipping/subscribe', {});
  assert.deepEqual([settled.status, settled.body.created], [200, 0]);

  // 2. Réponse perdue APRÈS création, abonnement invisible dans la liste pendant un temps (liste non
  // supposée à jour) : rien n'est recréé, ni tout de suite ni après la quarantaine sans confirmation ;
  // il est adopté dès qu'il apparaît.
  const c = await sandbox();
  const cbase = c.deps.transport;
  let lose = 1;
  let hidden = true;
  c.deps.transport = async (url, init) => {
    const res = await cbase(url, init);
    const path = new URL(url).pathname;
    if (init.method === 'POST' && path === SUB_PATH && lose > 0) { lose -= 1; throw new TypeError('fetch failed'); }
    if (init.method === 'GET' && path === SUB_PATH && hidden) {
      const body = await res.json();
      return new Response(JSON.stringify({ ...body, content: body.content.filter((s) => s.eventType !== 'DOCUMENT_CREATED') }), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }
    return res;
  };
  assert.equal((await c.sensitive('POST', '/api/admin/shipping/subscribe')).body.error, 'subscription_uncertain');
  assert.equal(c.sim.subscriptions.length, 2, 'créé chez Boxtal malgré la réponse perdue');
  assert.equal((await c.sensitive('POST', '/api/admin/shipping/subscribe')).body.error, 'subscription_in_progress');
  // Confirmation trop tôt : ignorée, toujours aucun appel.
  assert.equal((await c.sensitive('POST', '/api/admin/shipping/subscribe', { confirm_absent: ['DOCUMENT_CREATED'] })).body.error, 'subscription_in_progress');
  c.clock.t += SUBSCRIPTION_QUARANTINE;
  const late = await c.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.deepEqual([late.status, late.body.error], [503, 'subscription_uncertain']);
  assert.equal(c.subPosts(), 2, 'aucune nouvelle création sans confirmation');
  hidden = false;
  const adopted = await c.sensitive('POST', '/api/admin/shipping/subscribe');
  assert.equal(adopted.status, 200, JSON.stringify(adopted.body));
  assert.deepEqual([adopted.body.created, adopted.body.unverified], [0, ['DOCUMENT_CREATED']]);
  assert.equal(c.sim.subscriptions.length, 2);
  assert.equal(await c.count(`SELECT COUNT(*) FROM boxtal_subscriptions WHERE attempt_id IS NOT NULL`), 0, 'tentative close à l’adoption');
});

test('BC11 restauration : commande impayée dans la copie puis payée, copie antérieure à 0012, nouvelle restauration, décision du fondateur, nouvelles commandes libres', async () => {
  // 1. Commande « pending » dans la copie ; payée et bordereau acheté après ; copie restaurée ;
  // paiement rejoué par Stripe : rapprochement exigé, aucun second achat.
  const b = await sandbox();
  const checkout = await b.checkout('TEST-M', '10.81.1.1');
  const id = await b.count('SELECT id FROM orders WHERE stripe_session_id = ?', checkout.sid);
  const snapshot = await dumpDatabase(b.real);
  b.stripe.pay(checkout.sid, { customer: CUSTOMER });
  const paid = event('checkout.session.completed', checkout.sid);
  assert.equal(await b.webhook(paid), 200);
  assert.equal((await b.create(id)).body.result, 'created');
  const bought = await b.label(id);
  const restored = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(restored, snapshot, { createdAt: b.clock.now() - 60, now: b.clock.now() }), []);
  b.use(restored);
  const holds = await b.rows('SELECT order_id, state, backup_at, restored_at FROM shipping_restore_holds');
  assert.deepEqual(holds, [{ order_id: id, state: 'pending', backup_at: b.clock.now() - 60, restored_at: b.clock.now() }]);
  assert.equal(await b.webhook(paid), 200);
  assert.equal(await b.count('SELECT status FROM orders WHERE id = ?', id), 'paid', 'Stripe rapproche normalement le paiement');
  const waiting = (await b.call('GET', '/api/admin/health')).body.checks.find((c) => c.name === 'Expéditions Boxtal');
  assert.equal(waiting.state, 'alert');
  assert.match(waiting.detail, /1 commande\(s\) restaurée\(s\) à rapprocher avec Boxtal avant tout bordereau/);
  const order = (await b.call('GET', `/api/admin/orders/${id}`)).body;
  assert.equal(order.order?.shipping?.restore_hold ?? order.shipping?.restore_hold, true);
  const held = await b.create(id);
  assert.equal(held.body.result, 'held');
  assert.equal(held.body.order.shipping.label.error.code, 'restored_backup');
  assert.equal(b.purchases(), 1, 'aucun second achat');
  assert.equal(await b.count(`SELECT COUNT(*) FROM notifications WHERE kind = 'label_uncertain'`), 1);
  assert.equal(await b.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'label_held' AND result = 'restored_backup'`), 1);
  const health = (await b.call('GET', '/api/admin/health')).body.checks.find((c) => c.name === 'Expéditions Boxtal');
  assert.match(health.detail, /1 bordereau\(x\) à vérifier/);
  // Une nouvelle demande ne rachète toujours rien.
  assert.equal((await b.create(id)).body.result, 'in_progress');
  // Décision du fondateur (Face ID) : le bordereau acheté après la copie existe chez Boxtal.
  const decided = await b.sensitive('POST', `/api/admin/orders/${id}/label-decision`, { decision: 'exists', boxtal_ref: bought.boxtal_id });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  assert.deepEqual(await b.rows('SELECT state, decision, actor FROM shipping_restore_holds WHERE order_id = ?', id), [{ state: 'cleared', decision: 'exists', actor: 'fondateur' }]);
  assert.equal((await b.create(id)).body.result, 'already_created');
  assert.equal(b.purchases(), 1);
  // 2. Nouvelle restauration d'une copie prise après cette décision : la commande est de nouveau
  // retenue (la copie ne connaît pas la suite).
  const later = await dumpDatabase(b.real);
  const again = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(again, later, { now: b.clock.now() + 10 }), []);
  assert.deepEqual((await again.prepare('SELECT state, decision FROM shipping_restore_holds WHERE order_id = ?').bind(id).all()).results, [{ state: 'pending', decision: null }]);
  // 3. Commande créée après la restauration : jamais retenue, bordereau normal.
  const fresh = await b.order('10.81.1.9');
  assert.equal((await b.create(fresh)).body.result, 'created');
  assert.equal(b.purchases(), 2);
  // Commande expédiée à la main avant la copie : toujours retenue (aucun achat), sans alerte inutile.
  const manual = await b.order('10.81.1.7');
  assert.equal((await b.call('POST', `/api/admin/orders/${manual}/fulfil`, { step: 'prepared' })).status, 200);
  assert.equal((await b.call('POST', `/api/admin/orders/${manual}/fulfil`, { step: 'shipped', carrier: 'La Poste', tracking: '6A12345678901' })).status, 200);
  const shippedCopy = await dumpDatabase(b.real);
  const shippedBack = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(shippedBack, shippedCopy, { now: b.clock.now() + 20 }), []);
  b.use(shippedBack);
  assert.equal(await b.count(`SELECT state FROM shipping_restore_holds WHERE order_id = ?`, manual), 'pending');
  const quiet = (await b.call('GET', '/api/admin/health')).body.checks.find((c) => c.name === 'Expéditions Boxtal');
  assert.doesNotMatch(quiet.detail, /restaurée/, 'commande déjà expédiée : retenue sans alerte');
  assert.equal((await b.create(manual)).body.result, 'held', 'retenue : aucun achat');
  assert.equal(b.purchases(), 2);

  // 4. Décision « aucun envoi » : retenue levée, puis un bordereau peut être demandé.
  const c = await sandbox();
  const other = await c.order('10.81.2.1');
  const copy = await dumpDatabase(c.real);
  const target = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(target, copy, { now: c.clock.now() }), []);
  c.use(target);
  assert.equal((await c.create(other)).body.result, 'in_progress', 'bordereau « à vérifier » posé dès la restauration');
  assert.equal((await c.sensitive('POST', `/api/admin/orders/${other}/label-decision`, { decision: 'absent' })).status, 200);
  assert.equal(await c.count('SELECT state FROM shipping_restore_holds WHERE order_id = ?', other), 'cleared');
  assert.equal((await c.create(other)).body.result, 'created');
  assert.equal(c.purchases(), 1);
  // 5. Copie antérieure aux expéditions Boxtal (0012) : la retenue est posée (table créée par la
  // restauration, même définition que 0014) et survit à l'application des migrations manquantes.
  const files = (await readdir(new URL('../../backend/migrations/', import.meta.url))).filter((n) => /^\d{4}_.*\.sql$/.test(n)).sort();
  const old = await emptyDatabase();
  await migrate(old, files.filter((n) => n < '0012'));
  await old.prepare(`INSERT INTO orders (id, number, reference, source, status, shipping_method, subtotal_cents, shipping_cents, total_cents, created_at, updated_at)
    VALUES ('ord-ancienne', 7, 'SL-ANCIENNE', 'storefront', 'pending', 'home', 7500, 850, 8350, 1, 1)`).run();
  const ancient = await dumpDatabase(old);
  const back = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(back, ancient, { now: 100 }), []);
  await migrate(back, files.filter((n) => n >= '0012'));
  assert.deepEqual((await back.prepare('SELECT order_id, state FROM shipping_restore_holds').all()).results, [{ order_id: 'ord-ancienne', state: 'pending' }]);
  // Même table que 0014, quelle que soit la fin de ligne du fichier de migration : Git pour Windows
  // peut l'extraire en CRLF, et SQLite garde le texte tel quel. Comparaison stricte du texte (fins
  // de ligne seules ramenées à LF : colonnes, types, clés et CHECK compris) et de la structure.
  const eol = (text) => text.replace(/\r\n?/g, '\n');
  const migration = await readFile(new URL('../../backend/migrations/0014_boxtal_restauration_tentatives.sql', import.meta.url), 'utf8');
  assert.ok(eol(migration).includes(`${RESTORE_HOLDS_TABLE};`), 'même définition dans la migration');
  const shape = async (d) => ({
    sql: (await d.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'shipping_restore_holds'`).first()).sql,
    columns: (await d.prepare('PRAGMA table_info(shipping_restore_holds)').all()).results,
    indexes: (await d.prepare('PRAGMA index_list(shipping_restore_holds)').all()).results.map(({ name, unique, origin, partial }) => ({ name, unique, origin, partial })),
  });
  const restoredShape = await shape(back);
  assert.ok(!restoredShape.sql.includes('\r'), 'table de la restauration écrite en LF');
  for (const ending of ['\n', '\r\n']) {
    const text = eol(migration).replace(/\n/g, ending);
    const viaMigration = await emptyDatabase();
    await migrate(viaMigration, files.filter((n) => n < '0014'));
    await viaMigration.batch(text.split('--> statement-breakpoint').map((x) => x.trim()).filter(Boolean).map((x) => viaMigration.prepare(x)));
    const migrated = await shape(viaMigration);
    assert.equal(migrated.sql.includes('\r\n'), ending === '\r\n', 'texte de la migration gardé tel quel par SQLite');
    assert.equal(eol(restoredShape.sql), eol(migrated.sql), `table créée par la restauration identique à celle de 0014 (${ending === '\n' ? 'LF' : 'CRLF'})`);
    assert.deepEqual(restoredShape.columns, migrated.columns);
    assert.deepEqual(restoredShape.indexes, migrated.indexes);
    assert.equal(restoredShape.columns.length, 7);
  }
  // 6. Copie sans commande : rien n'est écrit, la base restaurée reste identique à la copie.
  const empty = await emptyDatabase();
  await migrate(empty, files);
  const blank = await dumpDatabase(empty);
  const blankBack = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(blankBack, blank), []);
  assert.deepEqual((await dumpDatabase(blankBack)).tables, blank.tables);
});

test('BC12 registre hors base : retour arrière sans la barrière (Time Travel), commande absente de la copie recréée par le rejeu, décision du fondateur, KV illisible, refusé ou absent hors des bancs', async () => {
  const b = await sandbox();
  b.env.BACKUPS = createKV();
  const id = await b.order('10.81.3.1');
  const before = await dumpDatabase(b.real);
  assert.equal((await b.create(id)).body.result, 'created');
  const bought = await b.label(id);
  const noted = { v: 1, label: bought.id, external: bought.external_id, at: bought.requested_at };
  assert.deepEqual(JSON.parse(await b.env.BACKUPS.get(`ledger/label/${id}`)), noted);
  const sid = await b.count('SELECT stripe_session_id FROM orders WHERE id = ?', id);
  assert.deepEqual(JSON.parse(await b.env.BACKUPS.get(`ledger/sale/${sid}`)), noted, 'aussi sous la vente Stripe');
  const keys = (await b.env.BACKUPS.list()).keys.map((k) => k.name).sort();
  assert.deepEqual(keys, [`ledger/label/${id}`, `ledger/sale/${sid}`]);
  assert.ok(!JSON.stringify(noted).includes(CUSTOMER.email) && !JSON.stringify(noted).includes('rue'), 'aucune coordonnée dans le registre');
  // Base revenue en place à l'instant d'avant l'achat, sans passer par la restauration.
  const rewound = await emptyDatabase();
  await rewind(rewound, before);
  b.use(rewound);
  assert.equal(await b.count('SELECT COUNT(*) FROM shipping_labels'), 0);
  const held = await b.create(id);
  assert.equal(held.body.result, 'held');
  assert.equal(held.body.order.shipping.label.error.code, 'ledger_mismatch');
  assert.equal(b.purchases(), 1, 'aucun second achat après le retour arrière');
  const decided = await b.sensitive('POST', `/api/admin/orders/${id}/label-decision`, { decision: 'exists', boxtal_ref: bought.boxtal_id });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  const placeholder = await b.label(id);
  assert.equal(JSON.parse(await b.env.BACKUPS.get(`ledger/label/${id}`)).label, placeholder.id, 'registre mis à jour par la décision');
  assert.equal((await b.create(id)).body.result, 'already_created');
  assert.equal(b.purchases(), 1);
  // Commande ABSENTE de la copie : vente du lien 1.0 réglée après la copie, bordereau acheté, copie
  // restaurée, paiement rejoué par Stripe : la commande est recréée sous un autre identifiant ; la clé
  // de la vente retient tout second achat.
  const d = await sandbox();
  d.env.BACKUPS = createKV();
  const copy = await dumpDatabase(d.real);
  assert.equal(copy.tables.orders.length, 0);
  const link = d.stripe.linkSession('m', 7500, CUSTOMER);
  d.stripe.sessions.get(link).shipping_details = { name: CUSTOMER.name, address: CUSTOMER.address };
  const sale = event('checkout.session.completed', link);
  assert.equal(await d.webhook(sale), 200);
  const first = await d.count('SELECT id FROM orders WHERE stripe_session_id = ?', link);
  assert.equal(await d.count('SELECT status FROM orders WHERE id = ?', first), 'paid');
  assert.equal((await d.create(first)).body.result, 'created');
  const original = await d.label(first);
  const target = await emptyDatabase();
  assert.deepEqual(await restoreDatabase(target, copy, { now: d.clock.now() }), []);
  d.use(target);
  assert.equal(await d.count('SELECT COUNT(*) FROM shipping_restore_holds'), 0, 'rien à retenir dans la copie');
  assert.equal(await d.webhook(sale), 200);
  const again = await d.count('SELECT id FROM orders WHERE stripe_session_id = ?', link);
  assert.notEqual(again, first, 'commande recréée sous un autre identifiant');
  assert.equal(await d.count('SELECT status FROM orders WHERE id = ?', again), 'paid');
  const recreated = await d.create(again);
  assert.equal(recreated.body.result, 'held');
  assert.deepEqual([recreated.body.order.shipping.label.error.code, recreated.body.order.shipping.label.error.field], ['ledger_mismatch', original.external_id]);
  assert.match(recreated.body.order.shipping.label.error.text, new RegExp(`Référence notée : « ${original.external_id} »`));
  assert.equal(d.purchases(), 1, 'aucun second achat pour la vente recréée');
  assert.equal((await d.sensitive('POST', `/api/admin/orders/${again}/label-decision`, { decision: 'exists', boxtal_ref: original.boxtal_id })).status, 200);
  const attached = await d.label(again);
  assert.equal(JSON.parse(await d.env.BACKUPS.get(`ledger/sale/${link}`)).label, attached.id);
  assert.equal(JSON.parse(await d.env.BACKUPS.get(`ledger/label/${again}`)).label, attached.id);
  assert.equal((await d.create(again)).body.result, 'already_created');
  assert.equal(d.purchases(), 1);

  // KV illisible : aucun achat ; écriture refusée : rien n'est envoyé à Boxtal.
  const c = await sandbox();
  const other = await c.order('10.81.3.2');
  c.env.BACKUPS = { get: async () => { throw new Error('kv down'); }, put: async () => {} };
  const unreadable = await c.create(other);
  assert.deepEqual([unreadable.status, unreadable.body.error], [503, 'service_unavailable']);
  c.env.BACKUPS = { get: async () => null, put: async () => { throw new Error('kv refused'); } };
  const unwritten = await c.create(other);
  assert.equal(unwritten.body.result, 'failed');
  assert.equal(unwritten.body.order.shipping.label.error.code, 'ledger_unavailable');
  assert.equal(c.purchases(), 0);
  // Hors des bancs d'essai (ici le poste local), registre obligatoire : sans liaison KV, aucun achat.
  delete c.env.BACKUPS;
  c.env.ENVIRONMENT = 'local';
  const missing = await c.create(other);
  assert.deepEqual([missing.status, missing.body.error, missing.body.reason], [503, 'not_configured', 'ledger_missing']);
  const health = (await c.call('GET', '/api/admin/health')).body.checks.find((x) => x.name === 'Expéditions Boxtal');
  assert.equal(health.state, 'alert');
  assert.match(health.detail, /registre hors base absent \(liaison KV BACKUPS\) : aucun bordereau possible/);
  assert.equal(c.purchases(), 0);
  c.env.BACKUPS = createKV();
  assert.equal((await c.create(other)).body.result, 'created');
  assert.equal(c.purchases(), 1);
});

test('BC13 ENVIRONMENT absent aux entrées déployées : webhook, STUDIO, tâche planifiée et boutique refusés par défaut ; client direct des bancs inchangé', async () => {
  const b = await sandbox();
  const id = await b.order('10.81.4.1');
  assert.equal((await b.create(id)).body.result, 'created');
  const label = await b.label(id);
  delete b.env.ENVIRONMENT;
  const boxtalCalls = () => b.sim.requests.filter((r) => r.path.startsWith('/shipping/') || r.path.startsWith('/api/v1/')).length;
  const requests = boxtalCalls();
  const body = JSON.stringify({ id: 'evt-sans-env', type: 'TRACKING_CHANGED', shippingOrderId: label.boxtal_id, shipmentExternalId: label.external_id,
    payload: { trackings: [{ status: 'DELIVERED', isFinal: true }] } });
  const hook = await handleOps(new Request(`${STUDIO}/webhooks/boxtal`, { method: 'POST', body,
    headers: { 'Content-Type': 'application/json', 'x-bxt-signature': await boxtalSignature(body, BX.BOXTAL_WEBHOOK_SECRET) } }), b.env, { deps: b.deps });
  assert.deepEqual([hook.status, (await hook.json()).error], [403, 'environment_refused']);
  assert.equal(await b.count(`SELECT COUNT(*) FROM boxtal_events WHERE id = 'evt-sans-env'`), 0);
  const other = await b.order('10.81.4.2');
  const refused = await b.create(other);
  assert.deepEqual([refused.status, refused.body.error, refused.body.reason], [503, 'not_configured', 'environment_refused']);
  await runScheduled(b.env, { deps: b.deps });
  assert.equal(boxtalCalls(), requests, 'aucun appel à Boxtal sans environnement déclaré');
  const health = (await b.call('GET', '/api/admin/health')).body.checks.find((c) => c.name === 'Expéditions Boxtal');
  assert.deepEqual([health.state, health.detail], ['alert', 'Refusé : ENVIRONMENT non déclaré dans la configuration (refus par défaut)']);
  const relays = await b.api('GET', '/api/relay-points?postcode=75011');
  assert.equal(relays.body.error, 'relay_unavailable');
  // Client construit directement (bancs, scripts) : régime local inchangé.
  assert.ok(createBoxtal({ ...BX }));
  b.env.ENVIRONMENT = 'test';
  assert.equal((await b.create(other)).body.result, 'created');
});

test('BC14 migration 0014 : base 0013 peuplée conservée, colonnes vides, collision annulée en entier ; vrai Wrangler local, quatorze migrations, seconde application sans effet', async () => {
  const files = (await readdir(new URL('../../backend/migrations/', import.meta.url))).filter((n) => /^\d{4}_.*\.sql$/.test(n) && n < '0014').sort();
  const db = await emptyDatabase();
  await migrate(db, files);
  await db.batch([db.prepare(`INSERT INTO boxtal_subscriptions (app_fp, event_type, callback_url, state, error_code, updated_at)
    VALUES ('app', 'DOCUMENT_CREATED', 'https://studio.test/webhooks/boxtal', 'uncertain', 'uncertain', 5)`),
  db.prepare(`INSERT INTO shipping_labels (id, order_id, purpose, attempt, external_id, mode, method, offer, state, requested_at, updated_at)
    VALUES ('lbl-13', NULL, 'test', 1, 'SAYLESS-ESSAI-0013', 'sandbox', 'home', 'MONR-DomicileFrance', 'created', 1, 2)`),
  db.prepare(`UPDATE settings SET value = 'sandbox' WHERE key = 'boxtal_mode'`)]);
  const before = await dumpDatabase(db);
  await migrate(db, ['0014_boxtal_restauration_tentatives.sql']);
  const after = await dumpDatabase(db);
  for (const [name, rows] of Object.entries(before.tables)) {
    const cols = rows.length ? Object.keys(rows[0]) : [];
    assert.deepEqual(after.tables[name].map((r) => Object.fromEntries(cols.map((c) => [c, r[c]]))), rows, name);
  }
  assert.deepEqual([after.tables.boxtal_subscriptions[0].attempt_id, after.tables.boxtal_subscriptions[0].attempt_at], [null, null]);
  assert.deepEqual(after.tables.shipping_restore_holds, []);
  assert.equal(after.tables.settings.find((s) => s.key === 'boxtal_mode').value, 'sandbox', 'mode existant conservé, jamais forcé');
  // Collision sur une colonne : rien n'est ajouté.
  const clash = await emptyDatabase();
  await migrate(clash, files);
  await clash.prepare('ALTER TABLE boxtal_subscriptions ADD COLUMN attempt_at INTEGER').run();
  const clashBefore = await dumpDatabase(clash);
  await assert.rejects(migrate(clash, ['0014_boxtal_restauration_tentatives.sql']));
  assert.deepEqual(await dumpDatabase(clash), clashBefore);
  // Vrai CLI Wrangler, exclusivement --local, identifiant fictif.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'sayless-0014-'));
  const folder = join(dir, 'migrations');
  const config = join(dir, 'wrangler.json');
  await mkdir(folder);
  await writeFile(config, JSON.stringify({ name: 'sayless-0014-local', compatibility_date: '2026-05-15',
    d1_databases: [{ binding: 'DB', database_name: 'sayless-0014-local', database_id: '11111111-2222-4333-8444-777777777777', migrations_dir: folder }] }));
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
    await sql(`INSERT INTO boxtal_subscriptions (app_fp, event_type, callback_url, state, updated_at) VALUES ('app', 'TRACKING_CHANGED', 'https://studio.test/webhooks/boxtal', 'active', 1)`);
    await cp(join(root, 'backend/migrations/0014_boxtal_restauration_tentatives.sql'), join(folder, '0014_boxtal_restauration_tentatives.sql'));
    await run(['migrations', 'apply', 'DB']);
    const query = `SELECT (SELECT COUNT(*) FROM d1_migrations) AS migrations, (SELECT COUNT(*) FROM shipping_restore_holds) AS holds, state, attempt_id FROM boxtal_subscriptions`;
    assert.deepEqual(await sql(query), [{ migrations: 14, holds: 0, state: 'active', attempt_id: null }]);
    await run(['migrations', 'apply', 'DB']);
    assert.deepEqual(await sql(query), [{ migrations: 14, holds: 0, state: 'active', attempt_id: null }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
