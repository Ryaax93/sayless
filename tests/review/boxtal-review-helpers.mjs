// Contre-audit Work : D1 et routeurs réels, transports strictement simulés.
// Signature des webhooks calculée indépendamment par OpenSSL (node:crypto).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { studio, STUDIO } from '../backend/studio-helpers.mjs';
import { BX, boxtalSim } from '../backend/boxtal-sim.mjs';
import { handleOps } from '../../backend/src/routes.mjs';

export const SENDER = { first_name: 'Audit', last_name: 'Fictif', email: 'sender@example.invalid', phone: '+33100000001',
  street: '1 rue du Test', postcode: '75011', city: 'Paris' };
export const CUSTOMER = { name: 'Cliente Fictive', email: 'customer@example.invalid', phone: '+33100000002',
  address: { line1: '2 rue du Test', postal_code: '75012', city: 'Paris', country: 'FR' } };

export async function sandbox() {
  const b = await studio({ 'TEST-M': 8 });
  Object.assign(b.env, BX);
  b.sim = boxtalSim(b.clock);
  delete b.deps.relays;
  b.deps.transport = b.sim.transport;
  const { auth, res } = await b.enroll();
  assert.equal(res.status, 200);
  b.auth = auth;
  b.sensitive = async (path, body = {}) => {
    assert.equal((await b.stepUp(auth)).status, 200);
    return b.call('POST', path, body);
  };
  assert.equal((await b.sensitive('/api/admin/shipping/settings', { mode: 'sandbox', sender: SENDER })).status, 200);
  b.order = async (suffix = 1) => {
    const paid = await b.buy('TEST-M', '10.65.0.' + suffix, { customer: CUSTOMER });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    return (await b.real.prepare('SELECT id FROM orders WHERE stripe_session_id = ?').bind(paid.sid).first()).id;
  };
  b.label = (id) => b.real.prepare('SELECT * FROM shipping_labels WHERE order_id = ? ORDER BY attempt DESC LIMIT 1').bind(id).first();
  b.create = (id) => b.sensitive('/api/admin/orders/' + id + '/label');
  b.hook = async (event, { env = b.env, raw = JSON.stringify(event), signature } = {}) => {
    const sig = signature ?? createHmac('sha256', BX.BOXTAL_WEBHOOK_SECRET).update(raw).digest('hex');
    const r = await handleOps(new Request(STUDIO + '/webhooks/boxtal', { method: 'POST', body: raw,
      headers: { 'x-bxt-signature': sig, 'Content-Type': 'application/json' } }), env, { deps: b.deps });
    return { status: r.status, body: await r.json() };
  };
  b.event = (label, status, id) => ({ id: id ?? 'audit-' + crypto.randomUUID(), type: 'TRACKING_CHANGED',
    shipmentExternalId: label.external_id, shippingOrderId: label.boxtal_id,
    payload: { trackings: [b.sim.advance(label.boxtal_id, status)] } });
  return b;
}

export const purchases = (b) => b.sim.requests.filter((r) => r.method === 'POST' && r.path === '/shipping/v3.1/shipping-order').length;
