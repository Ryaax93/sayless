// Boxtal Sandbox SIMULÉ pour les tests : mêmes adresses, mêmes formes de réponse que l'API v3
// (relevées dans la documentation et chez des intégrations publiques du Sandbox) et le devis v1 en XML.
// Aucun appel réseau réel ; aucune donnée réelle. Ce banc ne prouve rien sur le vrai Sandbox : la
// recette réelle reste celle du fondateur (docs/BOXTAL.md, procédure PowerShell).
import { randomBytes } from 'node:crypto';

export const BX = Object.freeze({
  BOXTAL_SANDBOX_ACCESS_KEY: 'sandbox-acces-de-test-0001',
  BOXTAL_SANDBOX_SECRET_KEY: 'sandbox-secret-de-test-0001',
  BOXTAL_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
});
const AUTH = `Basic ${Buffer.from(`${BX.BOXTAL_SANDBOX_ACCESS_KEY}:${BX.BOXTAL_SANDBOX_SECRET_KEY}`).toString('base64')}`;
const respond = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { 'Content-Type': typeof body === 'string' ? 'application/xml' : 'application/json', ...headers } });
const error = (status, code, field = null) => respond(status, { timestamp: '2026-11-28T12:00:00+01:00', status,
  errors: [{ code, parameters: field ? [{ code, field, value: `'${field}' valeur reprise par Boxtal` }] : [] }] });

// Points relais fictifs (noms et adresses inventés) autour d'un code postal : un indisponible, un en
// Corse (hors zone), un sans horaires connus.
export function fakePoints(postcode = '75011') {
  const point = (code, name, street, pc, city, extra = {}) => ({ distanceFromSearchLocation: 120 + code.length * 37,
    parcelPoint: { code, name, compatibleNetworks: ['CHRP_SHOP_ONLY_NETWORK'], location: { street, city, postalCode: pc, countryIsoCode: 'FR',
      position: { latitude: 48.8566, longitude: 2.3781 } }, openingDays: { MONDAY: [{ openingTime: '10:00', closingTime: '19:00' }], SUNDAY: [] }, ...extra } });
  return [
    point('TEST01', 'RELAIS TEST UN', '1 RUE DU TEST', postcode, 'PARIS'),
    point('TEST02', 'RELAIS TEST DEUX', '2 RUE DU TEST', postcode, 'PARIS', { openingDays: undefined }),
    point('TESTHS', 'RELAIS TEST FERME', '3 RUE DU TEST', postcode, 'PARIS', { status: 'UNAVAILABLE' }),
    point('TESTCO', 'RELAIS TEST CORSE', '4 RUE DU TEST', '20000', 'AJACCIO'),
  ];
}

// Devis v1 fictif (structure du XML de Boxtal, valeurs inventées), entités XML comprises.
export const QUOTE_XML = `<?xml version='1.0' encoding='UTF-8'?><cotation><shipment>
<offer><operator><code>CHRP</code><label>Chronopost</label></operator><service><code>Chrono2ShopDirect</code><label>2Shop Direct</label></service>
<price><currency>EUR</currency><tax-exclusive>4.50</tax-exclusive><tax-inclusive>5.40</tax-inclusive></price>
<collection><type><code>DROPOFF_POINT</code></type></collection><delivery><type><code>PICKUP_POINT</code></type></delivery></offer>
<offer><operator><code>MONR</code><label>Mondial Relay</label></operator><service><code>DomicileFrance</code><label>Domicile France</label></service>
<price><currency>EUR</currency><tax-exclusive>6.50</tax-exclusive><tax-inclusive>7.80</tax-inclusive></price>
<collection><type><code>DROPOFF_POINT</code></type></collection><delivery><type><code>HOME</code></type></delivery></offer>
<offer><operator><code>MONR</code><label>Mondial Relay</label></operator><service><code>CpourToi</code><label>C.pourToi&#174; &amp; relais</label></service>
<price><currency>EUR</currency><tax-exclusive>3.80</tax-exclusive><tax-inclusive>4.56</tax-inclusive></price>
<collection><type><code>DROPOFF_POINT</code></type></collection><delivery><type><code>PICKUP_POINT</code></type></delivery></offer>
<offer><operator><code>POFR</code><label>Colissimo</label></operator><service><code>ColissimoAccess</code><label>Colissimo Domicile</label></service>
<price><currency>EUR</currency><tax-exclusive>7.90</tax-exclusive><tax-inclusive>9.48</tax-inclusive></price>
<collection><type><code>POST_OFFICE</code></type></collection><delivery><type><code>HOME</code></type></delivery></offer>
</shipment></cotation>`;

export function boxtalSim(clock) {
  const sim = { hosts: [], requests: [], orders: new Map(), purchases: 0, subscriptions: [], down: false,
    // Pannes ciblées : `next` = réponse forcée pour la prochaine requête qui correspond (méthode + chemin).
    next: [], loseCreate: false, docsAfter: 0, points: fakePoints, quote: QUOTE_XML, seq: 0, beforeCreate: null };
  sim.fail = (method, path, response) => sim.next.push({ method, path, response });
  sim.transport = async (input, init = {}) => {
    const url = new URL(String(input));
    sim.hosts.push(url.host);
    if (!['api.boxtal.build', 'test.envoimoinscher.com'].includes(url.host)) throw new TypeError(`hôte inattendu pendant les tests : ${url.host}`);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    sim.requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: init.headers });
    if (sim.down) throw new TypeError('fetch failed');
    const forced = sim.next.findIndex((f) => f.method === method && url.pathname.startsWith(f.path));
    if (forced >= 0) {
      const [f] = sim.next.splice(forced, 1);
      if (f.response === 'network') throw new TypeError('fetch failed');
      return f.response();
    }
    if (init.headers?.Authorization !== AUTH) return error(401, 'UnauthorizedException');
    const path = url.pathname;
    if (url.host === 'test.envoimoinscher.com') return path === '/api/v1/cotation' ? respond(200, sim.quote) : error(404, 'NotFound');
    if (method === 'GET' && path === '/shipping/v3.2/parcel-point-by-shipping-offer') {
      const q = Object.fromEntries(url.searchParams);
      if (q.operationType !== 'ARRIVAL' || !q.shippingOfferCode) return error(422, 'RequestValidationException', 'operationType');
      return respond(200, { timestamp: 't', status: 200, content: sim.points(q.postalCode) });
    }
    if (method === 'GET' && path === '/shipping/v3.1/content-category') return respond(200, { status: 200, content: [{ id: 'content:v1:40110', label: 'Tissus, vêtements neufs' }] });
    if (path === '/shipping/v3.1/subscription') {
      if (method === 'GET') return respond(200, { status: 200, content: sim.subscriptions.map((s) => ({ ...s, webhookSecret: null })) });
      if (method === 'POST') {
        const s = { id: `sub-${sim.subscriptions.length + 1}`, appId: 'app-test', status: 'ACTIVE', eventType: body.eventType, callbackUrl: body.callbackUrl, secret: body.webhookSecret };
        sim.subscriptions.push(s);
        return respond(200, { status: 200, content: { ...s, webhookSecret: null } });
      }
    }
    if (method === 'POST' && path === '/shipping/v3.1/shipping-order') {
      const shipment = body?.shipment ?? {};
      if (!body?.shippingOfferCode) return error(422, 'RequestValidationException', 'shippingOfferCode');
      if (body.shippingOfferCode.includes('2Shop') && !shipment.pickupPointCode) return error(422, 'RequestValidationException', 'shipment.pickupPointCode');
      for (const side of ['fromAddress', 'toAddress']) {
        const a = shipment[side];
        if (!a?.contact?.firstName || !a.contact.lastName || !a.contact.email || !/^\+\d{8,15}$/.test(a.contact.phone ?? '') || !a.location?.street || !a.location.city) {
          return error(422, 'RequestValidationException', `shipment.${side}`);
        }
      }
      await sim.beforeCreate?.();
      sim.seq += 1;
      sim.purchases += 1;
      const id = `261128120${sim.seq}${body.shippingOfferCode.slice(0, 4)}TEST${sim.seq}FR`;
      const order = { id, shipmentId: String(9000 + sim.seq), status: 'PENDING', offer: body.shippingOfferCode, externalId: shipment.externalId,
        price: body.shippingOfferCode.startsWith('CHRP') ? 4.5 : 6.5, tracking: [], docsChecks: 0, body };
      sim.orders.set(id, order);
      if (sim.loseCreate) throw new TypeError('fetch failed'); // commande créée chez Boxtal, réponse perdue
      return respond(200, { timestamp: 't', status: 200, content: { id, shipmentId: order.shipmentId, status: 'PENDING',
        deliveryPriceExclTax: { value: order.price, currency: 'EUR' }, insurancePriceExclTax: null, expectedTakingOverDate: '2026-11-30', estimatedDeliveryDate: '2026-12-03' } });
    }
    const m = /^\/shipping\/v3\.1\/shipping-order\/([A-Za-z0-9_-]+)(\/shipping-document|\/tracking)?$/.exec(path);
    if (m) {
      const order = sim.orders.get(m[1]);
      if (!order) return error(m[2] ? 422 : 404, 'ShippingOrderNotFoundException');
      const content = { id: order.id, shipmentId: order.shipmentId, status: order.status, deliveryPriceExclTax: { value: order.price, currency: 'EUR' } };
      if (!m[2] && method === 'GET') return respond(200, { status: 200, content });
      if (!m[2] && method === 'DELETE') {
        if (order.tracking.some((t) => t.status !== 'ANNOUNCED')) return error(422, 'ShippingOrderCancellationException');
        order.status = 'CANCELLED';
        return respond(200, { status: 200, content: { ...content, status: 'CANCELLED' } });
      }
      if (m[2] === '/shipping-document') {
        order.docsChecks += 1;
        if (order.docsChecks <= sim.docsAfter) return error(422, 'UnexpectedException');
        return respond(200, { status: 200, content: [{ type: 'LABEL', format: 'PDF_A4', url: `https://document.boxtal.build/shipping-label/${order.id}_bordereau_1.pdf?Expires=1&Signature=test` }] });
      }
      if (m[2] === '/tracking') return respond(200, { status: 200, content: order.tracking.length ? [trackingOf(order)] : [] });
    }
    return error(404, 'NotFound');
  };
  // Le transporteur fait avancer le colis (le Sandbox envoie des événements fictifs toutes les quelques minutes).
  sim.advance = (id, status, { number = `CR${id.slice(-8)}`, url = `https://www.laposte.fr/outils/suivre-vos-envois?code=${id.slice(-8)}` } = {}) => {
    const order = sim.orders.get(id);
    order.tracking.push({ status, at: clock?.t ?? 0, number, url });
    return trackingOf(order);
  };
  return sim;
}
function trackingOf(order) {
  const last = order.tracking.at(-1);
  return { packageId: `${last.number}1`, packageExternalId: null, trackingNumber: last.number, packageTrackingUrl: last.url,
    trackingDateTime: `2026-11-28 ${String(order.tracking.length).padStart(2, '0')}:00:00`, status: last.status, message: 'Message du transporteur (simulé)',
    isFinal: ['DELIVERED', 'RETURNED'].includes(last.status),
    history: order.tracking.map((t, i) => ({ trackingDateTime: `2026-11-28 ${String(i + 1).padStart(2, '0')}:00:00`, status: t.status, message: 'Étape simulée', location: null, isFinal: false })) };
}
