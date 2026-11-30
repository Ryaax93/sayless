// Contre-audit ciblé Work : routeurs et D1 réels en local, aucun appel aux fournisseurs.
// Les anciennes assertions P3-R1a/b restent inchangées dans leur fichier d'origine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, createPrivateKey, diffieHellman, hkdfSync, createDecipheriv, verify } from 'node:crypto';
import { startDatabases, stopDatabases, bench } from '../backend/helpers.mjs';
import { studio } from '../backend/studio-helpers.mjs';
import { keys, device, ENDPOINT } from './push-review-helpers.mjs';
import { setVapidStore } from '../../backend/src/vapid-store.mjs';
import { deliverOutbox, maybeDailyReport } from '../../backend/src/notify.mjs';
import { runScheduled } from '../../backend/src/routes.mjs';

before(async () => { await startDatabases(); setVapidStore(null); });
after(stopDatabases);
const deliver = (b) => { const { ctx, deps } = b.context(); return deliverOutbox(ctx, deps.senders, deps); };
const notify = (b, kind, ref, level = 'info') => b.context().deps.notify({ kind, ref, level, title: 'Recette locale', body: ref });
const channel = (b) => b.count("SELECT state FROM channel_health WHERE channel = 'push'");

// Déchiffrement indépendant avec Node/OpenSSL, pas avec les fonctions cryptographiques du produit.
async function decrypt(binary, recipient) {
  const bytes = Buffer.from(binary);
  assert.ok(bytes.length > 102 && bytes.length <= 4096);
  assert.equal(bytes.readUInt32BE(16), 4096);
  assert.equal(bytes[20], 65);
  const senderRaw = bytes.subarray(21, 86);
  const sender = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: senderRaw.subarray(1, 33).toString('base64url'), y: senderRaw.subarray(33).toString('base64url') }, format: 'jwk' });
  const receiver = createPrivateKey({ key: await crypto.subtle.exportKey('jwk', recipient.pair.privateKey), format: 'jwk' });
  const shared = diffieHellman({ privateKey: receiver, publicKey: sender });
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), Buffer.from(recipient.p256dh, 'base64url'), senderRaw]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, Buffer.from(recipient.auth, 'base64url'), info, 32));
  const salt = bytes.subarray(0, 16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(bytes.subarray(-16));
  const clear = Buffer.concat([decipher.update(bytes.subarray(86, -16)), decipher.final()]);
  assert.equal(clear.at(-1), 2);
  return JSON.parse(clear.subarray(0, -1).toString());
}

test('AP-A1 requêtes réelles normalisées : aucun Topic, en-têtes et chiffrement intacts ; deux commandes, rapport de 10 h et reprise', async (t) => {
  const b = await studio();
  b.clock.t = Date.parse('2026-11-28T09:00:00Z') / 1000;
  await b.enroll();
  Object.assign(b.env, await keys());
  b.deps.channels = ['push'];
  const recipients = new Map();
  for (const [i, endpoint] of [ENDPOINT, `${ENDPOINT}-DEUX`].entries()) recipients.set(endpoint, await device(b.real, b.clock.now() + i, endpoint));
  const pub = createPublicKey({ key: await crypto.subtle.exportKey('jwk', b.env.pair.publicKey), format: 'jwk' });
  const seen = [];
  let retryCalls = 0;
  b.deps.transport = async (url, init) => {
    assert.ok(recipients.has(url), 'réseau externe interdit dans ce banc');
    const request = new Request(url, init);
    const h = request.headers;
    assert.equal(request.method, 'POST');
    assert.equal(h.has('topic'), false, 'vérification insensible à la casse au niveau Request');
    assert.deepEqual([...h.keys()].sort(), ['authorization', 'content-encoding', 'content-type', 'ttl', 'urgency']);
    assert.equal(h.get('ttl'), '86400');
    assert.equal(h.get('content-encoding'), 'aes128gcm');
    assert.equal(h.get('content-type'), 'application/octet-stream');
    const [, jwt, publicKey] = h.get('authorization').match(/^vapid t=([^,]+), k=(.+)$/);
    assert.equal(publicKey, b.env.VAPID_PUBLIC_KEY);
    const [header, encoded, signature] = jwt.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { typ: 'JWT', alg: 'ES256' });
    const claims = JSON.parse(Buffer.from(encoded, 'base64url'));
    assert.equal(claims.aud, new URL(url).origin);
    assert.equal(claims.sub, b.env.VAPID_SUBJECT);
    assert.ok(claims.exp > b.clock.now() && claims.exp <= b.clock.now() + 86400);
    assert.equal(verify('sha256', Buffer.from(`${header}.${encoded}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), true);
    const body = await decrypt(await request.arrayBuffer(), recipients.get(url));
    assert.equal(h.get('urgency'), body.level === 'critical' ? 'high' : 'normal');
    seen.push({ kind: body.kind, body: body.body, endpoint: url });
    return new Response(null, { status: body.kind === 'payment_failed' && ++retryCalls <= 2 ? 503 : 201 });
  };
  const manual = await b.call('POST', '/api/admin/push/test', { endpoint: ENDPOINT });
  assert.equal(manual.body.devices[0].status, 201);
  await notify(b, 'order_paid', 'commande-A');
  await notify(b, 'order_paid', 'commande-B', 'critical');
  await deliver(b);
  const c = b.context();
  assert.equal(await maybeDailyReport(c.ctx, c.deps), '2026-11-28');
  assert.equal(await maybeDailyReport(c.ctx, c.deps), null);
  await deliver(b);
  await notify(b, 'payment_failed', 'reprise');
  await deliver(b);
  assert.equal(await b.count("SELECT status FROM outbox WHERE dedupe = 'push:payment_failed:reprise'"), 'pending');
  b.clock.t += 120;
  await deliver(b);
  assert.equal(await b.count("SELECT COUNT(*) FROM outbox WHERE status = 'sent'"), 4);
  assert.equal(await b.count("SELECT COUNT(*) FROM notifications WHERE kind = 'daily_report'"), 1);
  assert.equal(seen.length, 11);
  assert.deepEqual(seen.filter((x) => x.kind === 'order_paid').map((x) => x.body).sort(), ['commande-A', 'commande-A', 'commande-B', 'commande-B']);
  assert.equal(seen.filter((x) => x.kind === 'daily_report').length, 2);
  assert.equal(await b.count("SELECT COUNT(*) FROM notifications WHERE kind = 'channel_failure'"), 0);
  t.diagnostic('11 requêtes simulées, 2 appareils : chaque en-tête vérifié et chaque charge déchiffrée indépendamment ; rapport unique.');
});

test('AP-A2 succès automatique dépassé au dernier lot SQL : nouveau refus conservé et ancien message réellement remis', async () => {
  const b = await studio();
  await b.enroll();
  Object.assign(b.env, await keys());
  b.deps.channels = ['push'];
  await device(b.real, b.clock.now());
  let calls = 0;
  b.deps.transport = async () => ++calls === 2 ? new Response(null, { status: 201 }) : new Response('{"reason":"BadJwtToken"}', { status: 403 });
  await notify(b, 'order_paid', 'panne-initiale');
  await deliver(b);
  assert.equal(await channel(b), 'failing');
  await notify(b, 'order_paid', 'ancien-succes');
  let injected = false;
  b.env.DB.state.beforeBatch = async (statements) => {
    if (injected || !statements.some((s) => s.includes("UPDATE outbox SET status = 'sent'"))) return false;
    injected = true;
    b.env.DB.state.beforeBatch = null;
    b.clock.t += 1;
    await notify(b, 'order_paid', 'nouvel-echec');
    await deliver(b);
    assert.equal(await channel(b), 'failing');
    return true;
  };
  await deliver(b);
  assert.equal(injected, true);
  assert.equal(await b.count("SELECT status FROM outbox WHERE dedupe = 'push:order_paid:ancien-succes'"), 'sent');
  assert.equal(await b.count("SELECT status FROM outbox WHERE dedupe = 'push:order_paid:nouvel-echec'"), 'dead');
  assert.equal(await b.count('SELECT last_status FROM push_subscriptions'), 403);
  assert.equal(await channel(b), 'failing');
  assert.equal(await b.count("SELECT COUNT(*) FROM notifications WHERE kind = 'channel_failure' AND resolved_at IS NULL"), 1);
});

test('AP-A3 dix appareils, Apple et Discord refusent : transactions bornées, historique conservé, aucune cascade', async (t) => {
  const b = await bench();
  Object.assign(b.env, await keys(), { DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/RECETTE_NON_REELLE' });
  b.clock.t = Date.parse('2026-11-28T00:00:00Z') / 1000;
  const start = b.clock.now();
  b.deps.channels = ['push', 'discord'];
  for (let i = 0; i < 10; i += 1) await device(b.real, start + i, `${ENDPOINT}-${i}`);
  let calls = 0;
  b.deps.transport = async (url, init) => {
    calls += 1;
    if (new URL(url).hostname === 'web.push.apple.com') {
      assert.equal(new Headers(init.headers).has('topic'), false);
      return new Response('{"reason":"BadWebPushTopic"}', { status: 400 });
    }
    assert.equal(new URL(url).hostname, 'discord.com');
    return new Response(null, { status: 403 });
  };
  for (let i = 0; i < 8; i += 1) await notify(b, 'order_paid', `lot-${i}`);
  let maxD1 = 0, maxExternal = 0;
  for (let minute = 0; minute < 16; minute += 1) {
    b.clock.t = start + minute * 60;
    const r = await runScheduled(b.env, { deps: b.deps });
    assert.ok(Object.values(r).every((v) => typeof v !== 'string' || !v.startsWith('erreur:')), JSON.stringify(r));
    assert.ok(r.budget.queries <= 50 && r.budget.external <= 50);
    maxD1 = Math.max(maxD1, r.budget.queries);
    maxExternal = Math.max(maxExternal, r.budget.external);
  }
  // À 1 h à Paris : ni rapport de 10 h, ni sauvegarde (à partir de 3 h).
  // Huit messages métier sur deux canaux + deux incidents sur l'autre canal = 18 envois.
  assert.equal(await b.count('SELECT COUNT(*) FROM outbox'), 18);
  assert.deepEqual((await b.rows("SELECT dedupe FROM outbox WHERE dedupe LIKE '%:order_paid:%' ORDER BY dedupe")).map((r) => r.dedupe),
    ['discord', 'push'].flatMap((c) => Array.from({ length: 8 }, (_, i) => `${c}:order_paid:lot-${i}`)));
  assert.equal(await b.count("SELECT COUNT(*) FROM outbox WHERE status = 'dead'"), 18);
  assert.equal(await b.count("SELECT COUNT(*) FROM notifications WHERE kind = 'channel_failure'"), 2);
  assert.equal(await b.count('SELECT COUNT(*) FROM push_subscriptions WHERE expired_at IS NULL'), 10);
  assert.equal(calls, 99);
  b.clock.t = start + 7200;
  await runScheduled(b.env, { deps: b.deps });
  assert.equal(calls, 99, 'aucun nouvel appel deux heures plus tard sans nouvel événement');
  assert.equal(await b.count('SELECT COUNT(*) FROM outbox'), 18);
  t.diagnostic(`Dix appareils, 99 appels simulés ; maximum ${maxD1} appels D1 et ${maxExternal} externes par cron. CPU hébergé non mesuré.`);
});
