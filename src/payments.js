import { createHmac, timingSafeEqual } from 'node:crypto';
import { tx } from './db.js';
import { fail } from './errors.js';
import { publish } from './events.js';
import config from './config.js';

const TOLERANCE_SECONDS = 300;

export function verifySignature(header, rawBody) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header || '');
  if (!m) fail(401, 'BAD_SIGNATURE', 'Missing or malformed X-Signature');
  const expected = createHmac('sha256', config.webhookSecret).update(`${m[1]}.${rawBody}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(m[2], 'hex'))) fail(401, 'BAD_SIGNATURE', 'Signature does not match');
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > TOLERANCE_SECONDS) fail(401, 'STALE_SIGNATURE', 'Timestamp is too old');
}

export async function processPayment(event) {
  const { order_id: orderId, amount } = event.data;
  const result = await tx(async (t) => {
    const [order] = await t('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (!order) fail(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (Math.abs(Number(order.total) - amount) > 0.001) fail(422, 'AMOUNT_MISMATCH', 'Amount differs from order total');
    // The event id is recorded in the same transaction as its effect.
    const fresh = await t('INSERT INTO payment_events (id, order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id', [event.id, orderId]);
    if (!fresh.length || order.payment_status !== 'PENDING') return { received: true, duplicate: true };
    await t('UPDATE orders SET payment_status=$1 WHERE id=$2', [order.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID', orderId]);
    return { received: true, duplicate: false };
  });
  if (!result.duplicate) await publish(orderId, 'payment');
  return result;
}
