#!/usr/bin/env node
// Assistant de l'environnement de TEST Cloudflare de SAYLESS (offre gratuite, sans domaine ni DNS).
// À lancer sur l'ordinateur du fondateur, dans le dossier du projet, après `npx wrangler login` :
//
//   node scripts/test-env.mjs               installe ou met à jour l'environnement de test
//   node scripts/test-env.mjs etat          adresse de STUDIO et contrôle de santé
//   node scripts/test-env.mjs secret NOM    saisit un secret (Discord, Resend, Stripe test, Boxtal Sandbox) sans l'afficher
//   node scripts/test-env.mjs boxtal-webhook   crée sur ce PC le secret du webhook Boxtal et l'envoie, sans l'afficher
//   node scripts/test-env.mjs reglage NOM valeur    règle une valeur non secrète (EMAIL_FROM, EMAIL_REPLY_TO)
//   node scripts/test-env.mjs compte ID     choisit le compte Cloudflare s'il y en a plusieurs
//   node scripts/test-env.mjs diagnostic    état des notifications, en lecture seule (codes et nombres)
//
// Ce que l'assistant fait : une base D1 « sayless-test », un espace de sauvegarde, le Worker
// « sayless-ops-test » sur une adresse *.workers.dev. Rien d'autre : ni domaine, ni DNS, ni
// Stripe réel, ni boutique publique. Les secrets sont créés sur cet ordinateur et envoyés
// directement à Cloudflare ; aucun n'est affiché. Chaque étape est vérifiée avant la suivante.
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OPS = join(ROOT, 'ops');
// Fichiers locaux, ignorés par Git. SAYLESS_TEST_ENV_LOCAL_DIR ne sert qu'aux tests automatiques.
const LOCAL = process.env.SAYLESS_TEST_ENV_LOCAL_DIR ?? OPS;
const CONFIG = join(LOCAL, 'wrangler.test.local.toml');
const STATE = join(LOCAL, 'test-env.local.json');
const SECRETS = process.env.SAYLESS_SECRETS_DIR ?? join(homedir(), 'sayless-secrets-test');
const WRANGLER = process.env.SAYLESS_WRANGLER ?? join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const WORKER = 'sayless-ops-test';
const DATABASE = 'sayless-test';
const NAMESPACE = 'sayless-test-backups';
// Discord : webhook unique (DISCORD_WEBHOOK_URL) et/ou un webhook par salon (docs/DISCORD.md).
const DISCORD_SALONS = ['COMMANDES', 'EXPEDITIONS', 'RETOURS', 'STOCK', 'FINANCES', 'RAPPORT', 'ALERTES', 'SECURITE', 'SITE', 'SAUVEGARDES'];
const SECRET_NAMES = ['DISCORD_WEBHOOK_URL', ...DISCORD_SALONS.map((s) => `DISCORD_WEBHOOK_${s}`),
  'RESEND_API_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'TURNSTILE_SECRET',
  // Boxtal : clés de l'application API v3 du compte SANDBOX uniquement (le code n'appelle que boxtal.build).
  'BOXTAL_SANDBOX_ACCESS_KEY', 'BOXTAL_SANDBOX_SECRET_KEY'];
// WEBAUTHN_ENGINE : « simplewebauthn » ajoute la vérification Face ID par la bibliothèque, SEULEMENT
// après la validation du fondateur ; « sayless » revient à la vérification seule de SAYLESS.
const SETTING_NAMES = ['EMAIL_FROM', 'EMAIL_REPLY_TO', 'WEBAUTHN_ENGINE'];

class Stop extends Error {}
const say = (line = '') => console.log(line);
const stop = (...lines) => { throw new Stop(lines.join('\n')); };
const step = (n, title) => say(`\n[${n}] ${title}`);
const done = (detail) => say(`    OK : ${detail}`);

// Accord explicite avant toute création ou mise en ligne chez Cloudflare (SAYLESS_TEST_ENV_CONFIRM :
// réponse fournie d'avance, pour les tests automatiques seulement).
async function confirm(question) {
  let answer = process.env.SAYLESS_TEST_ENV_CONFIRM;
  if (answer === undefined) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { answer = await rl.question(`${question} Tape OUI pour continuer : `); } finally { rl.close(); }
  }
  if (String(answer).trim().toUpperCase() !== 'OUI') stop('Rien n’a été fait.');
}

let state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {};
const save = () => writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`);

// Wrangler du projet (version figée par package-lock), lancé sans terminal interactif : les
// confirmations prennent leur valeur par défaut et la sortie peut être lue.
function wrangler(args, { cwd = ROOT, interactive = false } = {}) {
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', FORCE_COLOR: '0', NO_COLOR: '1' };
  if (state.account_id) env.CLOUDFLARE_ACCOUNT_ID = state.account_id;
  const run = spawnSync(process.execPath, [WRANGLER, ...args], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    stdio: interactive ? 'inherit' : 'pipe' });
  if (run.error) stop(`Impossible de lancer Wrangler (${run.error.code ?? run.error.message}). As-tu lancé « npm ci » dans ce dossier ?`);
  return { code: run.status, out: `${run.stdout ?? ''}`, err: `${run.stderr ?? ''}` };
}
const parseJson = (text, open) => {
  const start = text.indexOf(open);
  const end = text.lastIndexOf(open === '[' ? ']' : '}');
  if (start < 0 || end < start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
};
const tail = (r) => `${r.err}\n${r.out}`.trim().split('\n').slice(-12).join('\n');

const toml = (value) => JSON.stringify(String(value));
function writeConfig() {
  const vars = {
    ENVIRONMENT: 'staging',
    PUBLIC_ORIGIN: 'https://sayless-boutique-test.pages.dev',
    VAPID_SUBJECT: 'https://saylessbrand.fr',
    ...state.public,
    ...(state.url ? { STUDIO_ORIGIN: state.url, STUDIO_RP_ID: new URL(state.url).hostname } : {}),
    ...state.settings,
  };
  writeFileSync(CONFIG, [
    '# Fichier LOCAL généré par scripts/test-env.mjs : environnement de TEST seulement (adresse *.workers.dev).',
    '# Jamais versionné : identifiants propres à ton compte Cloudflare. Ne pas modifier à la main.',
    `name = ${toml(WORKER)}`,
    'main = "worker.mjs"',
    'compatibility_date = "2026-05-15"',
    'workers_dev = true',
    'preview_urls = false',
    '',
    '[assets]',
    'directory = "../dist-studio"',
    'run_worker_first = ["/api/*", "/webhooks/*", "/health"]',
    '',
    '[vars]',
    ...Object.entries(vars).map(([k, v]) => `${k} = ${toml(v)}`),
    '',
    '[triggers]',
    'crons = ["* * * * *"]',
    '',
    '# Journaux du Worker (offre gratuite) : erreurs visibles dans Workers & Pages > sayless-ops-test > Journaux.',
    '[observability]',
    'enabled = true',
    '',
    '[[d1_databases]]',
    'binding = "DB"',
    `database_name = ${toml(DATABASE)}`,
    `database_id = ${toml(state.database_id)}`,
    'migrations_dir = "../backend/migrations"',
    '',
    '[[kv_namespaces]]',
    'binding = "BACKUPS"',
    `id = ${toml(state.kv_id)}`,
    '',
  ].join('\n'));
}

async function check(url) {
  const base = process.env.SAYLESS_TEST_FETCH_BASE ?? url;
  try {
    const health = await (await fetch(`${base}/health`, { signal: AbortSignal.timeout(15000) })).json();
    const studio = await fetch(`${base}/api/admin/state`, { signal: AbortSignal.timeout(15000) });
    return { health, studio: studio.ok ? await studio.json() : { status: studio.status } };
  } catch {
    return null;
  }
}

function requireLogin() {
  const who = wrangler(['whoami', '--json']);
  const info = parseJson(who.out, '{');
  if (who.code !== 0 || !info?.loggedIn) {
    stop('Tu n’es pas connecté à Cloudflare sur cet ordinateur.', 'Lance : npx wrangler login', 'puis accepte dans la page qui s’ouvre, et relance : node scripts/test-env.mjs');
  }
  const accounts = info.accounts ?? [];
  if (!state.account_id) {
    if (accounts.length === 1) state.account_id = accounts[0].id;
    else {
      stop('Plusieurs comptes Cloudflare sont accessibles. Choisis celui du test :',
        ...accounts.map((a) => `  node scripts/test-env.mjs compte ${a.id}    (${a.name})`));
    }
  }
  const account = accounts.find((a) => a.id === state.account_id);
  if (!account) stop('Le compte choisi n’est plus accessible avec cette connexion. Relance : npx wrangler login');
  state.account_name = account.name;
  save();
  return { email: info.email, account };
}

async function install() {
  say('Environnement de TEST SAYLESS : adresse *.workers.dev, sans domaine, sans DNS, sans Stripe réel.');
  await confirm('Cette commande crée ou met à jour la base, l’espace de sauvegarde et le Worker de TEST sur ton compte Cloudflare (offre gratuite).');

  step(1, 'Ordinateur et connexion Cloudflare');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) stop(`Node.js ${process.versions.node} est trop ancien : installe la version LTS depuis nodejs.org.`);
  if (!existsSync(WRANGLER)) stop('Les outils du projet ne sont pas installés. Lance d’abord : npm ci');
  const { email, account } = requireLogin();
  done(`connecté (${email}), compte « ${account.name} »`);

  step(2, 'Secrets de test (créés sur cet ordinateur, jamais affichés)');
  if (!state.public) {
    if (!existsSync(join(SECRETS, 'worker-secrets.json'))) {
      const gen = spawnSync(process.execPath, [join(ROOT, 'scripts', 'generate-secrets.mjs'), '--env', 'test', '--out', SECRETS], { encoding: 'utf8' });
      if (gen.status !== 0) stop(`Création des secrets impossible : ${`${gen.stderr}`.trim()}`);
    }
    const lines = readFileSync(join(SECRETS, 'public-values.txt'), 'utf8').split(/\r?\n/).filter(Boolean);
    state.public = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    if (!state.public.VAPID_PUBLIC_KEY || !state.public.BACKUP_PUBLIC_KEY) stop(`Fichier incomplet : ${join(SECRETS, 'public-values.txt')}`);
    save();
  }
  done(`dossier privé ${SECRETS}`);

  step(3, `Base de données « ${DATABASE} » (D1, Europe de l’Ouest)`);
  const findDatabase = () => (parseJson(wrangler(['d1', 'list', '--json']).out, '[') ?? []).find((d) => d.name === DATABASE);
  let database = findDatabase();
  if (!database) {
    const created = wrangler(['d1', 'create', DATABASE, '--location', 'weur', '--cwd', tmpdir()]);
    if (created.code !== 0) stop('Création de la base refusée par Cloudflare :', tail(created));
    database = findDatabase();
  }
  if (!database?.uuid) stop('Base introuvable après sa création. Relance la commande dans une minute.');
  state.database_id = database.uuid;
  save();
  done(`base ${DATABASE}`);

  step(4, `Espace des sauvegardes chiffrées « ${NAMESPACE} » (Workers KV)`);
  const findNamespace = () => (parseJson(wrangler(['kv', 'namespace', 'list']).out, '[') ?? []).find((n) => n.title === NAMESPACE);
  let namespace = findNamespace();
  if (!namespace) {
    const created = wrangler(['kv', 'namespace', 'create', NAMESPACE, '--cwd', tmpdir()]);
    if (created.code !== 0) stop('Création de l’espace refusée par Cloudflare :', tail(created));
    namespace = findNamespace();
  }
  if (!namespace?.id) stop('Espace introuvable après sa création. Relance la commande dans une minute.');
  state.kv_id = namespace.id;
  save();
  writeConfig();
  done(`espace ${NAMESPACE}`);

  step(5, 'Tables de la base (migrations)');
  // Point de restauration noté avant toute migration (Time Travel de D1, gardé 7 jours sur l'offre
  // gratuite) : en cas de problème, la base revient à cet instant sans toucher au reste.
  const travel = wrangler(['d1', 'time-travel', 'info', DATABASE, '--json', '-c', CONFIG]);
  const bookmark = travel.code === 0 ? (parseJson(travel.out, '{')?.bookmark ?? `${travel.out}`.match(/\b[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}\b/)?.[0] ?? null) : null;
  if (bookmark) {
    state.restore_point = { bookmark, at: new Date().toISOString() };
    save();
    say(`   Point de restauration de la base : ${bookmark}`);
    say(`   (au besoin : npx wrangler d1 time-travel restore ${DATABASE} --bookmark=${bookmark} -c ${CONFIG})`);
  } else {
    say(`   Point de restauration non lu : Time Travel reste possible à la minute près pendant 7 jours (${new Date().toISOString()}).`);
  }
  const migrated = wrangler(['d1', 'migrations', 'apply', DATABASE, '--remote', '-c', CONFIG]);
  if (migrated.code !== 0) stop('Les migrations ont échoué :', tail(migrated));
  done(/No migrations to apply/.test(migrated.out) ? 'déjà à jour' : 'appliquées');

  step(6, 'Construction de SAYLESS STUDIO');
  const built = spawnSync(process.execPath, [join(OPS, 'build-studio.mjs')], { cwd: ROOT, encoding: 'utf8' });
  if (built.status !== 0) stop('Construction impossible :', `${built.stderr}`.trim());
  done('prête');

  step(7, `Mise en ligne du Worker « ${WORKER} » (environ 30 secondes)`);
  let firstSecrets = null;
  if (!state.secrets_uploaded) {
    const listed = wrangler(['secret', 'list', '-c', CONFIG]);
    const names = (listed.code === 0 ? parseJson(listed.out, '[') ?? [] : []).map((s) => s.name);
    if (names.includes('APP_SECRET')) {
      state.secrets_uploaded = true; // déjà envoyés lors d'une installation précédente : jamais remplacés
    } else {
      firstSecrets = join(SECRETS, 'worker-secrets.json');
      if (!existsSync(firstSecrets)) stop(`Secrets introuvables : ${firstSecrets}. Ne supprime pas ce dossier avant la fin de l’installation.`);
    }
  }
  const deploy = () => {
    const r = wrangler(['deploy', '-c', CONFIG, ...(firstSecrets ? ['--secrets-file', firstSecrets] : [])]);
    if (r.code !== 0) {
      const onboarding = `${r.err}\n${r.out}`.match(/https:\/\/dash\.cloudflare\.com\/\S+\/workers\/onboarding/);
      if (onboarding || /workers\.dev subdomain/.test(`${r.err}${r.out}`)) {
        stop('Ton compte n’a pas encore d’adresse workers.dev.', `Ouvre ${onboarding?.[0] ?? 'Workers & Pages dans le tableau de bord Cloudflare'}, choisis ton sous-domaine,`, 'puis relance : node scripts/test-env.mjs');
      }
      stop('La mise en ligne a échoué :', tail(r));
    }
    if (firstSecrets) { state.secrets_uploaded = true; firstSecrets = null; save(); }
    return r.out.match(new RegExp(`https://${WORKER}\\.[a-z0-9-]+\\.workers\\.dev`, 'i'))?.[0]?.toLowerCase() ?? null;
  };
  const url = deploy() ?? state.url;
  if (!url) stop('Mise en ligne faite, mais l’adresse n’a pas été lue. Ouvre Workers & Pages > sayless-ops-test dans Cloudflare et donne-moi l’adresse affichée (elle n’est pas secrète).');
  if (url !== state.url) {
    state.url = url;
    save();
    writeConfig();
    deploy(); // STUDIO n'accepte que son adresse exacte : seconde mise en ligne avec cette adresse
  }
  done(url);

  step(8, 'Contrôle en ligne');
  if (await report(url)) {
    say('\nInstallation terminée et vérifiée.');
    return true;
  }
  say('\nInstallation INCOMPLÈTE : l’environnement de test n’est pas encore opérationnel. Ne passe pas à la suite.');
  return false;
}

async function report(url) {
  const seen = await check(url);
  if (!seen) {
    say('    En attente : la toute première fois, l’adresse peut mettre quelques minutes à répondre.');
    say('    Relance dans 2 minutes : node scripts/test-env.mjs etat');
    return false;
  }
  const { health, studio } = seen;
  // Isolation : ce Worker doit être celui de TEST (staging), sans clé Stripe réelle.
  const isolated = health.environment === 'staging' && health.stripe !== 'live';
  const ok = health.ok === true && health.database === 'ok' && typeof studio.enrolled === 'boolean' && isolated;
  say(`    Base : ${health.database} ; tâche planifiée : ${health.scheduler} ; paiement Stripe : ${health.stripe}`);
  say(`    Environnement : ${health.environment ?? 'inconnu'} ; paiements : ${health.payments === 'closed' ? 'fermés' : health.payments === 'open' ? 'OUVERTS' : 'inconnus'}`);
  say(`    STUDIO : ${studio.enrolled ? 'iPhone déjà inscrit' : typeof studio.enrolled === 'boolean' ? 'prêt pour la première inscription' : `réponse ${studio.status}`}`);
  if (!isolated) say('    Ce Worker n’est pas un environnement de TEST isolé (ou porte une clé Stripe réelle) : arrêt.');
  if (!ok) { say('    Contrôle incomplet : copie-moi ces lignes (elles ne contiennent aucun secret).'); return false; }
  if (health.payments !== 'closed') say('    Attention : les paiements de test sont ouverts. Ils restent fermés tant que tu ne les ouvres pas dans STUDIO.');
  say(`\nSTUDIO est en ligne : ${url}`);
  if (!studio.enrolled) {
    say(`Code d’installation : dans le fichier ${join(SECRETS, 'CODE-STUDIO.txt')} (ouvre-le avec le Bloc-notes).`);
    say('Ne le colle jamais dans un chat ni un e-mail : tape-le directement sur ton iPhone.');
  }
  return true;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) return install();
  if (command === 'compte') {
    if (!/^[0-9a-f]{32}$/.test(rest[0] ?? '')) stop('Usage : node scripts/test-env.mjs compte <identifiant du compte (32 caractères)>');
    state.account_id = rest[0];
    save();
    return say('Compte enregistré. Relance : node scripts/test-env.mjs');
  }
  if (!state.url || !existsSync(CONFIG)) stop('Environnement pas encore installé. Lance : node scripts/test-env.mjs');
  if (command === 'etat') {
    say(`Compte « ${state.account_name} » ; Worker ${WORKER} ; base ${DATABASE}`);
    const ok = await report(state.url);
    say(ok ? '\nEnvironnement de TEST opérationnel.' : '\nEnvironnement de TEST NON opérationnel : ne passe pas à la suite.');
    return ok;
  }
  if (command === 'secret') {
    const name = rest[0];
    if (!SECRET_NAMES.includes(name)) stop(`Secrets possibles : ${SECRET_NAMES.join(', ')}`);
    say(`Colle la valeur de ${name} quand Wrangler la demande : elle ne s’affiche pas et part directement chez Cloudflare.`);
    if (name.startsWith('STRIPE_')) say('Mode TEST uniquement (clé sk_test_ ou rk_test_) : une clé réelle est refusée par l’environnement de test.');
    if (name.startsWith('DISCORD_')) say('Adresse complète du webhook (https://discord.com/api/webhooks/…). Une adresse d’un autre site est ignorée par le serveur.');
    if (name.startsWith('BOXTAL_')) say('Clé de l’application API v3 du compte Boxtal SANDBOX (environnement de test), jamais une clé de production : le serveur n’appelle que le Sandbox.');
    const r = wrangler(['secret', 'put', name, '-c', CONFIG], { interactive: true });
    if (r.code !== 0) stop('Secret non enregistré.');
    return say(`${name} enregistré. Contrôle : node scripts/test-env.mjs etat`);
  }
  if (command === 'reglage') {
    const [name, ...value] = rest;
    if (!SETTING_NAMES.includes(name) || !value.length) stop(`Usage : node scripts/test-env.mjs reglage ${SETTING_NAMES.join('|')} "valeur"`);
    if (name === 'WEBAUTHN_ENGINE' && !['simplewebauthn', 'sayless'].includes(value.join(' '))) stop('WEBAUTHN_ENGINE : « simplewebauthn » ou « sayless ».');
    await confirm(`${name} sera réglé et le Worker de TEST remis en ligne.`);
    state.settings = { ...state.settings, [name]: value.join(' ') };
    save();
    writeConfig();
    const r = wrangler(['deploy', '-c', CONFIG]);
    if (r.code !== 0) stop('Mise en ligne refusée :', tail(r));
    return say(`${name} réglé et mis en ligne.`);
  }
  // Secret du webhook Boxtal : 32 octets aléatoires créés sur ce PC, gardés dans le dossier des secrets
  // (le même à chaque relance, pour que les abonnements déjà créés restent valables), envoyés au Worker
  // par l'entrée standard de Wrangler. Jamais affiché ; à aucun moment dans une commande ou un fichier du projet.
  if (command === 'boxtal-webhook') {
    await confirm('Le secret du webhook Boxtal sera créé sur cet ordinateur (s’il n’existe pas) et envoyé au Worker de TEST, sans être affiché.');
    const file = join(SECRETS, 'boxtal-webhook-secret.txt');
    let secret = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
    if (!/^[0-9a-f]{64}$/.test(secret)) {
      secret = randomBytes(32).toString('hex');
      mkdirSync(SECRETS, { recursive: true });
      writeFileSync(file, `${secret}\n`, { mode: 0o600 });
    }
    const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', FORCE_COLOR: '0', NO_COLOR: '1' };
    if (state.account_id) env.CLOUDFLARE_ACCOUNT_ID = state.account_id;
    const run = spawnSync(process.execPath, [WRANGLER, 'secret', 'put', 'BOXTAL_WEBHOOK_SECRET', '-c', CONFIG], { cwd: ROOT, env, input: `${secret}\n`,
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    if (run.status !== 0) stop('Secret du webhook non enregistré :', `${run.stderr ?? ''}\n${run.stdout ?? ''}`.trim().split('\n').filter((l) => !l.includes(secret)).slice(-6).join('\n'));
    return say('BOXTAL_WEBHOOK_SECRET enregistré (valeur non affichée). Ensuite, dans STUDIO : Plus › Expéditions › Suivi automatique › Activer.');
  }
  if (command === 'diagnostic') return diagnostic();
  stop('Commandes : (aucune), etat, diagnostic, secret NOM, boxtal-webhook, reglage NOM valeur, compte ID');
}

// Diagnostic des notifications, en lecture seule (SELECT uniquement) : envois en échec par canal et
// par code, appareils iPhone (nombres et dates), premières alertes. Aucune adresse d'abonnement,
// clé, contenu de message ni donnée de client n'est lu. Requêtes valables avant et après la
// migration 0009, pour comprendre une panne avant la mise à jour.
function diagnostic() {
  if (!existsSync(CONFIG)) stop('Environnement pas encore installé. Lance : node scripts/test-env.mjs');
  const read = (sqlText) => {
    const r = wrangler(['d1', 'execute', DATABASE, '--remote', '--json', '--command', sqlText, '-c', CONFIG]);
    if (r.code !== 0) stop('Lecture de la base impossible :', tail(r));
    return parseJson(r.out, '[')?.[0]?.results ?? [];
  };
  const when = (t) => (t ? new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    .format(new Date(Number(t) * 1000)) : '—');
  say('Diagnostic des notifications (lecture seule : rien n’est modifié ; ni adresse, ni clé, ni donnée de client)');
  say('\nEnvois non remis, par canal, état et code :');
  const failed = read(`SELECT channel, status, COALESCE(last_error, '-') AS code, COUNT(*) AS n, MIN(at) AS premier, MAX(at) AS dernier
    FROM outbox WHERE status <> 'sent' GROUP BY channel, status, code ORDER BY n DESC LIMIT 15`);
  if (!failed.length) say('  aucun');
  for (const r of failed) say(`  ${r.channel} · ${r.status} · ${r.code} : ${r.n} (du ${when(r.premier)} au ${when(r.dernier)})`);
  const [devices] = read(`SELECT COUNT(*) AS n, COALESCE(SUM(failures), 0) AS echecs, MIN(created_at) AS premier, MAX(created_at) AS dernier,
    MAX(last_ok_at) AS succes FROM push_subscriptions`);
  say(`
Appareils iPhone enregistrés : ${devices?.n ?? 0} (abonnement du ${when(devices?.premier)}${devices?.n > 1 ? ` au ${when(devices?.dernier)}` : ''}) ; `
    + `échecs comptés : ${devices?.echecs ?? 0} ; dernier envoi accepté : ${when(devices?.succes)}`);
  say('\nPremières notifications, par type :');
  for (const r of read(`SELECT kind, COUNT(*) AS n, MIN(at) AS premier FROM notifications GROUP BY kind ORDER BY premier LIMIT 20`)) {
    say(`  ${r.kind} : ${r.n} (première le ${when(r.premier)})`);
  }
  const tables = new Set(read(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('channel_health', 'delivery_health')`).map((r) => r.name));
  if (tables.has('channel_health')) {
    say('\nÉtat des canaux (après la mise à jour) :');
    for (const r of read('SELECT channel, state, failures, last_error, since, last_ok_at FROM channel_health ORDER BY channel')) {
      say(`  ${r.channel} : ${r.state === 'failing' ? `en échec depuis le ${when(r.since)}, ${r.failures} message(s), ${r.last_error}` : 'OK'} ; dernier succès : ${when(r.last_ok_at)}`);
    }
  }
  // Après la migration 0010 : destinations en échec (salon Discord nommé, jamais son adresse) et
  // dernier essai iPhone, avec la réception constatée par l'iPhone lui-même.
  if (tables.has('delivery_health')) {
    say('\nDestinations en échec (salons Discord, iPhone, e-mails clients) :');
    // Après 0011 : un ancien webhook Discord remplacé (destination retirée) n'est plus une panne.
    const retired = read(`SELECT name FROM d1_migrations WHERE name = '0011_jeton_vapid_tentatives.sql'`).length > 0;
    const failing = read(`SELECT channel, label, failures, last_error, since FROM delivery_health WHERE state = 'failing'
      ${retired ? 'AND retired_at IS NULL' : ''} ORDER BY channel, label`);
    if (!failing.length) say('  aucune');
    for (const r of failing) say(`  ${r.channel} · ${r.label ?? 'destination'} : en échec depuis le ${when(r.since)}, ${r.failures} message(s), ${r.last_error}`);
    const [check] = read(`SELECT COUNT(*) AS n, MAX(test_sent_at) AS essai, MAX(received_at) AS recu FROM push_subscriptions WHERE expired_at IS NULL`);
    say(`\niPhone actifs : ${check?.n ?? 0} ; dernier essai : ${when(check?.essai)} ; dernière réception constatée sur l’iPhone : ${when(check?.recu)}`);
  }
  say('\nLecture : « aucun appareil abonné » = aucun iPhone enregistré côté serveur au moment de l’envoi ;'
    + ' « aucune notification remise » = Apple a refusé ou n’a pas répondu (code exact visible après la mise à jour, essai depuis STUDIO).');
  return true;
}

main().then((ok) => { if (ok === false) process.exitCode = 1; }).catch((e) => {
  if (e instanceof Stop) {
    console.error(`\nArrêt : ${e.message}`);
    process.exitCode = 1;
  } else {
    throw e;
  }
});
