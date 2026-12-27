import { createHmac } from 'node:crypto';

export const BASE = process.env.BASE_URL || 'http://localhost:3000';
export const near = { lat: 12.9716, lng: 77.5946 };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function api(method, path, { token, body, headers } = {}) {
  const res = await fetch(BASE + path, { method, body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: { ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  return { status: res.status, body: await res.json().catch(() => null) };
}
export const actors = async (n) => (await api('POST', '/api/eval/actors', { body: { near, rider_capacity: 2, ...n } })).body;

export function pay(orderId, amount, { id = `evt_${orderId}`, secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test' } = {}) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return api('POST', '/api/payments/webhook', { body: raw, headers: { 'x-signature': `t=${t},v1=${v1}` } });
}

export async function readyOrder(customer, restaurant) {
  const { body: order } = await api('POST', '/api/orders', { token: customer.token,
    headers: { 'idempotency-key': crypto.randomUUID() }, body: { restaurant_id: restaurant.id } });
  await pay(order.id, order.total);
  for (const status of ['ACCEPTED', 'READY'])
    await api('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status } });
  return order;
}
