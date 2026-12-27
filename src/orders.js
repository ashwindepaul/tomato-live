import { createHash } from 'node:crypto';
import { q, tx } from './db.js';
import { fail } from './errors.js';
import { publish, syncRiderOrders } from './events.js';
import { enqueueDispatch } from './dispatch.js';

// from -> to -> roles allowed to make that move (admin may make any listed move)
const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: [] },
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {}, CANCELLED: {},
};
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at' };

export function assertCanSee(order, user) {
  const owner = { customer: order?.customer_id, restaurant: order?.restaurant_id, rider: order?.rider_id }[user.role];
  // 404 rather than 403, so order ids of other people are not revealed.
  if (!order || (user.role !== 'admin' && owner !== user.sub)) fail(404, 'ORDER_NOT_FOUND', 'Order not found');
}

export async function createOrder(user, key, body) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const [restaurant] = await q("SELECT * FROM actors WHERE id=$1 AND role='restaurant'", [body.restaurant_id]);
  if (!restaurant) fail(422, 'UNKNOWN_RESTAURANT', 'Restaurant does not exist');
  const items = body.items ?? [{ name: 'Meal', qty: 1, price: 200 }];
  const total = items.reduce((s, i) => s + (i.price ?? 100) * (i.qty ?? i.quantity ?? 1), 0);
  const pickup = { lat: restaurant.lat ?? 12.9716, lng: restaurant.lng ?? 77.5946 };
  const drop = body.drop ?? body.location ?? { lat: pickup.lat + 0.01, lng: pickup.lng + 0.01 };

  const [created] = await q(`INSERT INTO orders
    (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng, idem_key, request_hash)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (customer_id, idem_key) DO NOTHING RETURNING *`,
    [user.sub, restaurant.id, JSON.stringify(items), total, pickup.lat, pickup.lng, drop.lat, drop.lng, key, hash]);
  if (created) return { order: created, created: true };
  const [existing] = await q('SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [user.sub, key]);
  if (existing.request_hash !== hash) fail(422, 'IDEMPOTENCY_KEY_REUSED', 'Key was used with a different body');
  return { order: existing, created: false };
}

export async function changeStatus(orderId, user, to) {
  const order = await tx(async (t) => {
    const [o] = await t('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    assertCanSee(o, user);
    const roles = TRANSITIONS[o.status][to];
    if (!roles) fail(409, 'ILLEGAL_TRANSITION', `Cannot move from ${o.status} to ${to}`);
    if (user.role !== 'admin' && !roles.includes(user.role)) fail(403, 'FORBIDDEN', `A ${user.role} cannot set ${to}`);
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') fail(409, 'PAYMENT_REQUIRED', 'Order is not paid yet');
    if (to === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider is assigned');

    const stamp = STAMP[to] ? `, ${STAMP[to]}=now()` : '';
    const [updated] = await t(`UPDATE orders SET status=$1${stamp} WHERE id=$2 RETURNING *`, [to, orderId]);
    if (to === 'DELIVERED' || to === 'CANCELLED') {
      await t("UPDATE offers SET status='EXPIRED' WHERE order_id=$1 AND status='PENDING'", [orderId]);
      if (o.rider_id) await t('UPDATE actors SET active=active-1 WHERE id=$1', [o.rider_id]);
      if (to === 'CANCELLED' && o.payment_status === 'PAID') {
        await t("UPDATE orders SET payment_status='REFUND_DUE' WHERE id=$1", [orderId]);
        updated.payment_status = 'REFUND_DUE';
      }
    }
    return updated;
  });
  if (order.rider_id) await syncRiderOrders(order.rider_id);
  if (to === 'READY') await enqueueDispatch(order.id);
  await publish(order.id, 'status');
  return order;
}
