// Client Boxtal en environnement SANDBOX uniquement : API v3 (JSON) pour les points relais, les
// commandes d'expédition, les bordereaux, le suivi et les abonnements aux webhooks ; API v1 (XML)
// pour le seul devis, que la v3 ne propose pas encore (documentation officielle de Boxtal).
//
// Garde d'environnement : aucune adresse de production n'existe dans ce module. Le client n'est même
// pas construit hors des environnements autorisés (test, TEST « staging », poste local) : en
// production ou dans un environnement inconnu, aucun appel à Boxtal et aucun webhook n'est accepté
// (routes.mjs), avant toute écriture. Dans un environnement autorisé, Boxtal n'est actif que si le
// fondateur a choisi « sandbox » dans STUDIO ET si les clés Sandbox sont saisies. Une clé de
// production envoyée au Sandbox est simplement refusée par Boxtal (401) : aucun achat réel n'est
// possible depuis ce code.
//
// Authentification Basic avec la clé d'accès et la clé secrète de l'application API v3 du compte
// Sandbox : confirmée pour la v3 par la documentation officielle. Pour le devis v1, leur réutilisation
// reste une HYPOTHÈSE tant qu'un essai réel en Sandbox ne l'a pas montrée ; des clés v1 dédiées
// (BOXTAL_SANDBOX_V1_ACCESS_KEY, BOXTAL_SANDBOX_V1_SECRET_KEY) servent au seul devis si elles sont
// saisies, sinon les clés v3 sont tentées. Jamais de clé de production pour contourner un refus.
// Les clés ne sont jamais journalisées, renvoyées
// au navigateur, ni placées dans une adresse. Les messages de Boxtal ne sont jamais relayés tels
// quels : seuls le statut HTTP, un code d'erreur court et le nom du champ en cause sont gardés.
export const SANDBOX = Object.freeze({ api: 'https://api.boxtal.build', quote: 'https://test.envoimoinscher.com/api/v1' });
const KEY = /^[A-Za-z0-9._~+/=-]{8,200}$/;
export const OFFER = /^[A-Z]{4}-[A-Za-z0-9]{2,40}$/;
export const POINT_CODE = /^[A-Za-z0-9_-]{1,30}$/;
const BOXTAL_ID = /^[A-Za-z0-9_-]{4,60}$/;
const MAX_BODY = 512 * 1024;
// Environnements où le Sandbox peut servir : bancs d'essai, Worker de TEST (« staging »), poste local.
const SANDBOX_ENVIRONMENTS = new Set(['test', 'staging', 'local']);
export const sandboxAllowed = (env) => env?.ENVIRONMENT === undefined || env?.ENVIRONMENT === null || env?.ENVIRONMENT === ''
  || SANDBOX_ENVIRONMENTS.has(env?.ENVIRONMENT);

// Corps lu par morceaux, borné : au-delà de `max` octets, la lecture s'arrête (null) sans tout
// charger en mémoire (webhook Boxtal, réponses de Boxtal).
export async function readCapped(stream, max) {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Empreintes (jamais les valeurs) : application Boxtal (clé d'accès) et secret du webhook utilisé à
// la création d'un abonnement, pour reconnaître une autre application ou une rotation du secret.
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
export async function appFingerprint(env) {
  const keys = boxtalKeys(env);
  return keys ? hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`sayless:boxtal-app:${keys.access}`))).slice(0, 24) : null;
}
export async function secretFingerprint(secret) {
  if (typeof secret !== 'string' || !secret) return null;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('sayless:boxtal-webhook-secret'))).slice(0, 24);
}

// Transporteur lisible d'après le code d'offre (les codes réseau de Boxtal ne le sont pas).
const CARRIERS = { CHRP: 'Chronopost', MONR: 'Mondial Relay', POFR: 'Colissimo', COPR: 'Colis Privé', SOGP: 'Relais Colis',
  UPSE: 'UPS', DHLE: 'DHL', SODX: 'Sodexi', CHRT: 'Chronopost' };
export const carrierName = (offer) => CARRIERS[String(offer ?? '').slice(0, 4)] ?? 'Transporteur';

export function boxtalKeys(env) {
  const access = typeof env?.BOXTAL_SANDBOX_ACCESS_KEY === 'string' ? env.BOXTAL_SANDBOX_ACCESS_KEY.trim() : '';
  const secret = typeof env?.BOXTAL_SANDBOX_SECRET_KEY === 'string' ? env.BOXTAL_SANDBOX_SECRET_KEY.trim() : '';
  return KEY.test(access) && KEY.test(secret) ? { access, secret } : null;
}
// Clés du devis v1 : dédiées si saisies (les deux, valides), sinon les clés v3 (compatibilité non
// démontrée : à vérifier en Sandbox). `source` : « v1 » ou « v3 », affiché dans la simulation.
export function quoteKeys(env) {
  const access = typeof env?.BOXTAL_SANDBOX_V1_ACCESS_KEY === 'string' ? env.BOXTAL_SANDBOX_V1_ACCESS_KEY.trim() : '';
  const secret = typeof env?.BOXTAL_SANDBOX_V1_SECRET_KEY === 'string' ? env.BOXTAL_SANDBOX_V1_SECRET_KEY.trim() : '';
  if (KEY.test(access) && KEY.test(secret)) return { access, secret, source: 'v1' };
  const v3 = boxtalKeys(env);
  return v3 ? { ...v3, source: 'v3' } : null;
}

// État de Boxtal pour cette invocation : réglage du fondateur (D1) + clés présentes + environnement.
export function boxtalStatus(env, settings = {}) {
  if (env?.ENVIRONMENT === 'production') return { ready: false, mode: 'off', keys: false, reason: 'production_refused' };
  if (!sandboxAllowed(env)) return { ready: false, mode: 'off', keys: false, reason: 'environment_refused' };
  const keys = Boolean(boxtalKeys(env));
  if (settings.boxtal_mode !== 'sandbox') return { ready: false, mode: 'off', keys, reason: 'off' };
  if (!keys) return { ready: false, mode: 'sandbox', keys, reason: 'keys_missing' };
  return { ready: true, mode: 'sandbox', keys, reason: null };
}

// Classes d'erreur :
// - rejected : Boxtal a refusé la demande (4xx, données à corriger) ; rien n'a été créé.
// - auth : clés refusées (401, 403) ; rien n'a été créé ; à corriger par le fondateur.
// - rate_limited : trop de demandes (429) ; rien n'a été créé ; réessayer plus tard.
// - transient : lecture impossible pour le moment (réseau, délai, 5xx) ; sans effet chez Boxtal.
// - uncertain : écriture (création, annulation, abonnement) dont l'issue est inconnue (réseau, délai,
//   408, 409, 5xx, réponse illisible) ; JAMAIS renvoyée automatiquement.
// - not_sent : requête jamais envoyée (budget de l'invocation épuisé) ; rien n'a pu être créé.
// - not_ready : bordereau ou suivi pas encore disponible juste après la commande.
// - not_found : référence inconnue de Boxtal.
export class BoxtalError extends Error {
  constructor(kind, { status = null, code = null, field = null, retryAfter = null } = {}) {
    super(`boxtal_${kind}`);
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.field = field;
    this.retryAfter = retryAfter;
  }
}
const SAFE = new Set(['GET', 'HEAD']);
const shortCode = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(v) ? v : null);
const shortField = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.[\]-]{1,80}$/.test(v) ? v : null);

// Erreur v3 : {"status": 422, "errors": [{"code": "...", "parameters": [{"code", "field", "value"}]}]}.
// La valeur (« value ») n'est jamais gardée : elle peut reprendre une donnée envoyée.
function errorDetail(body) {
  const first = Array.isArray(body?.errors) ? body.errors[0] : null;
  const param = Array.isArray(first?.parameters) ? first.parameters[0] : null;
  return { code: shortCode(first?.code) ?? shortCode(param?.code), field: shortField(param?.field) };
}

export function classify(method, status, body, retryAfter = null) {
  const safe = SAFE.has(method);
  const detail = errorDetail(body);
  if (status === 401 || status === 403) return new BoxtalError('auth', { status, ...detail });
  if (status === 429) return new BoxtalError('rate_limited', { status, ...detail, retryAfter });
  if (status === 404) return new BoxtalError(safe ? 'not_found' : 'rejected', { status, ...detail });
  if (status >= 500 || status === 408 || status === 409) return new BoxtalError(safe ? 'transient' : 'uncertain', { status, ...detail });
  return new BoxtalError('rejected', { status, ...detail });
}

const retryAfterOf = (response) => {
  const value = Number(response.headers.get('Retry-After'));
  return Number.isFinite(value) && value > 0 ? Math.min(Math.round(value), 3600) : null;
};

export function createBoxtal(env, { transport = fetch, timeoutMs = 8000 } = {}) {
  if (!sandboxAllowed(env)) return null;
  const keys = boxtalKeys(env);
  if (!keys) return null;
  const authorization = `Basic ${btoa(`${keys.access}:${keys.secret}`)}`;
  const quote = quoteKeys(env);
  const quoteAuthorization = `Basic ${btoa(`${quote.access}:${quote.secret}`)}`;

  async function call(method, path, { query = null, body = null, base = SANDBOX.api, accept = 'application/json', timeout = timeoutMs } = {}) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null || v === '') continue;
      for (const item of Array.isArray(v) ? v : [v]) params.append(k, String(item));
    }
    const qs = params.toString();
    const url = `${base}${path}${qs ? `?${qs}` : ''}`;
    let response;
    try {
      // Aucune redirection suivie : une autre adresse ne recevrait jamais les clés.
      response = await transport(url, { method, signal: AbortSignal.timeout(timeout), redirect: 'manual',
        headers: { Authorization: base === SANDBOX.quote ? quoteAuthorization : authorization, Accept: accept, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined });
    } catch (cause) {
      // Budget de l'invocation épuisé avant l'envoi : la requête n'est jamais partie (issue certaine).
      if (cause?.code === 'budget_exhausted') throw new BoxtalError('not_sent', { code: 'budget' });
      const code = cause?.name === 'TimeoutError' || cause?.name === 'AbortError' ? 'timeout' : 'network';
      throw new BoxtalError(SAFE.has(method) ? 'transient' : 'uncertain', { code });
    }
    if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') {
      await response.body?.cancel().catch(() => {});
      throw new BoxtalError(SAFE.has(method) ? 'transient' : 'uncertain', { status: response.status || null, code: 'redirect' });
    }
    let bytes;
    try {
      bytes = await readCapped(response.body, MAX_BODY);
    } catch {
      throw new BoxtalError(SAFE.has(method) ? 'transient' : 'uncertain', { status: response.status, code: 'body_lost' });
    }
    if (bytes === null) throw new BoxtalError(SAFE.has(method) ? 'transient' : 'uncertain', { status: response.status, code: 'body_too_large' });
    const text = new TextDecoder().decode(bytes);
    if (accept !== 'application/json') {
      if (!response.ok) throw classify(method, response.status, null, retryAfterOf(response));
      return text;
    }
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        if (!response.ok) throw classify(method, response.status, null, retryAfterOf(response));
        throw new BoxtalError(SAFE.has(method) ? 'transient' : 'uncertain', { status: response.status, code: 'invalid_json' });
      }
    }
    if (!response.ok) throw classify(method, response.status, data, retryAfterOf(response));
    return data ?? {};
  }

  // Juste après la commande, Boxtal répond 422 (UnexpectedException, ShippingOrderNotFoundException)
  // aux lectures du bordereau et du suivi au lieu de « pas encore » : liste vide, nouvel essai plus tard.
  const notYet = (error) => error instanceof BoxtalError && error.kind === 'rejected' && error.status === 422
    && ['UnexpectedException', 'ShippingOrderNotFoundException'].includes(error.code);
  const content = (data) => (Array.isArray(data?.content) ? data.content : []);
  const order = (data, method) => {
    const c = data?.content;
    if (!c || typeof c.id !== 'string' || !BOXTAL_ID.test(c.id)) {
      throw new BoxtalError(SAFE.has(method) ? 'transient' : 'uncertain', { code: 'invalid_response' });
    }
    const price = Number(c.deliveryPriceExclTax?.value);
    return { id: c.id, status: shortCode(c.status), price_ht_cents: Number.isFinite(price) && price >= 0 ? Math.round(price * 100) : null,
      estimated_delivery: typeof c.estimatedDeliveryDate === 'string' ? c.estimatedDeliveryDate.slice(0, 10) : null };
  };
  const id = (value) => {
    if (typeof value !== 'string' || !BOXTAL_ID.test(value)) throw new BoxtalError('rejected', { code: 'invalid_reference' });
    return encodeURIComponent(value);
  };

  return {
    sandbox: true,
    // Points relais acceptant une offre, côté destinataire (ARRIVAL) : codes valables pour cette offre.
    async parcelPoints({ offer, postcode, country = 'FR', city = null }) {
      if (!OFFER.test(offer ?? '')) throw new BoxtalError('rejected', { code: 'invalid_offer' });
      const data = await call('GET', '/shipping/v3.2/parcel-point-by-shipping-offer', { timeout: 6000,
        query: { countryIsoCode: country, postalCode: postcode, city, shippingOfferCode: offer, operationType: 'ARRIVAL' } });
      return content(data);
    },
    async createOrder(body) {
      return order(await call('POST', '/shipping/v3.1/shipping-order', { body }), 'POST');
    },
    async getOrder(ref) {
      return order(await call('GET', `/shipping/v3.1/shipping-order/${id(ref)}`, { timeout: 6000 }), 'GET');
    },
    async cancelOrder(ref) {
      const data = await call('DELETE', `/shipping/v3.1/shipping-order/${id(ref)}`);
      return data?.content ? order(data, 'DELETE') : { id: ref, status: 'CANCELLED', price_ht_cents: null, estimated_delivery: null };
    },
    async documents(ref) {
      try {
        return content(await call('GET', `/shipping/v3.1/shipping-order/${id(ref)}/shipping-document`, { timeout: 6000 }));
      } catch (error) {
        if (notYet(error)) return [];
        throw error;
      }
    },
    async tracking(ref) {
      try {
        return content(await call('GET', `/shipping/v3.1/shipping-order/${id(ref)}/tracking`, { timeout: 6000 }));
      } catch (error) {
        if (notYet(error)) return [];
        throw error;
      }
    },
    async subscriptions() {
      return content(await call('GET', '/shipping/v3.1/subscription', { timeout: 6000 }));
    },
    async subscribe({ eventType, callbackUrl, webhookSecret }) {
      const data = await call('POST', '/shipping/v3.1/subscription', { body: { eventType, callbackUrl, webhookSecret } });
      const c = data?.content ?? {};
      return { id: shortCode(c.id) ?? null, eventType: shortCode(c.eventType) ?? eventType, status: shortCode(c.status) };
    },
    // Contrôle de connexion en lecture seule (aucune création chez Boxtal).
    async check() {
      return content(await call('GET', '/shipping/v3.1/content-category', { timeout: 6000, query: { language: 'fr' } })).length;
    },
    // Devis v1 (XML) : tous les transporteurs pour un colis, d'un code postal à un autre. Clés v1
    // dédiées si saisies, sinon clés v3 (compatibilité à vérifier en Sandbox).
    quoteKeys: quote.source,
    async quote(query) {
      return parseQuote(await call('GET', '/cotation', { base: SANDBOX.quote, accept: 'application/xml', query, timeout: 8000 }));
    },
  };
}

// ---------- devis v1 (XML) ----------
// Lecture stricte et bornée des seuls champs utiles (codes, libellés, prix, types de collecte et de
// livraison) ; aucune interprétation du reste du document.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]{2,4});/g, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return ENTITIES[e] ?? m;
  });
const inner = (xml, tag) => {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? m[1] : null;
};
const textOf = (xml, ...path) => {
  let node = xml;
  for (const tag of path) {
    node = node === null ? null : inner(node, tag);
  }
  return node === null ? null : decode(node).trim().slice(0, 120);
};
// Montant strict : chiffres, au plus 4 décimales ; absent, vide ou mal formé = inconnu (jamais zéro).
// Conversion décimale exacte (aucune erreur d'arrondi binaire), demi-centime arrondi au centime supérieur.
const cents = (v) => {
  if (typeof v !== 'string' || !/^\d{1,4}(?:[.,]\d{1,4})?$/.test(v.trim())) return null;
  const [whole, fraction = ''] = v.trim().replace(',', '.').split('.');
  return Number(whole) * 100 + Math.round(Number(`${fraction}0000`.slice(0, 4)) / 100);
};

// Une offre n'est retenue que si ses deux montants sont présents et valides, en euros (devise écrite
// EUR dans la réponse), et si le TTC n'est pas inférieur au HT : une réponse incomplète ou dans une
// autre devise n'est jamais comparée au tarif client. `rejected` : nombre d'offres écartées.
export function parseQuote(xml) {
  if (typeof xml !== 'string' || xml.length > 400_000) throw new BoxtalError('transient', { code: 'invalid_quote' });
  if (/^\s*(<\?xml[^>]*>\s*)?<error[\s>]/.test(xml)) {
    throw new BoxtalError('rejected', { code: shortCode(textOf(xml, 'error', 'code')) ?? 'quote_error' });
  }
  const offers = [];
  let rejected = 0;
  const re = /<offer>([\s\S]*?)<\/offer>/g;
  let m;
  while ((m = re.exec(xml)) && offers.length < 80) {
    const block = m[1];
    const carrier = textOf(block, 'operator', 'code');
    const service = textOf(block, 'service', 'code');
    if (!carrier || !service || !/^[A-Z]{4}$/.test(carrier) || !/^[A-Za-z0-9]{2,40}$/.test(service)) {
      rejected += 1;
      continue;
    }
    const ht = cents(textOf(block, 'price', 'tax-exclusive'));
    const ttc = cents(textOf(block, 'price', 'tax-inclusive'));
    const currency = textOf(block, 'price', 'currency');
    if (ht === null || ttc === null || currency?.toUpperCase() !== 'EUR' || ttc < ht) {
      rejected += 1;
      continue;
    }
    offers.push({ code: `${carrier}-${service}`, carrier: textOf(block, 'operator', 'label') ?? carrierName(carrier),
      service: textOf(block, 'service', 'label') ?? service, ht_cents: ht, ttc_cents: ttc,
      collection: shortCode(textOf(block, 'collection', 'type', 'code')), delivery: shortCode(textOf(block, 'delivery', 'type', 'code')) });
  }
  return Object.defineProperty(offers, 'rejected', { value: rejected, enumerable: false });
}

// ---------- webhooks ----------
// x-bxt-signature = HMAC SHA-256 du corps brut avec le secret choisi à l'abonnement. L'encodage
// n'est pas documenté par Boxtal : hexadécimal (minuscules ou majuscules, avec ou sans « sha256= »)
// ou base64 du même condensé de 32 octets ; tout autre format est refusé. Comparaison à temps constant.
const encoder = new TextEncoder();
function decodeSignature(header) {
  let value = String(header ?? '').trim();
  if (/^sha256=/i.test(value)) value = value.slice(7);
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Uint8Array.from(value.match(/../g), (h) => parseInt(h, 16));
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) {
    try {
      const raw = atob(value.replace(/=$/, '').replaceAll('-', '+').replaceAll('_', '/') + '=');
      const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
      return bytes.length === 32 ? bytes : null;
    } catch {
      return null;
    }
  }
  return null;
}
export async function verifyBoxtalSignature(raw, header, secret) {
  if (typeof secret !== 'string' || secret.length < 16) return false;
  const provided = decodeSignature(header);
  if (!provided) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const body = typeof raw === 'string' ? encoder.encode(raw) : new Uint8Array(raw);
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, body));
  let diff = 0;
  for (let i = 0; i < 32; i += 1) diff |= expected[i] ^ provided[i];
  return diff === 0;
}
// Signature calculée comme Boxtal (tests et contrôle local seulement).
export async function boxtalSignature(raw, secret) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(raw)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export const _test = { decodeSignature, errorDetail };
