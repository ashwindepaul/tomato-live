import { redis } from './redis.js';
import { q } from './db.js';
import { getPosition, distanceKm } from './locations.js';

const SPEED_KMH = 20;
const PREP_MINUTES = 15;

export function etaMinutes(order, rider) {
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) return null;
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const mins = (a, b) => (distanceKm(a, b) / SPEED_KMH) * 60;
  if (order.status === 'PICKED_UP') return Math.ceil(mins(rider || pickup, drop));
  const prepLeft = order.status === 'READY' ? 0
    : Math.max(0, PREP_MINUTES - (Date.now() - new Date(order.accepted_at || order.created_at)) / 60000);
  const toPickup = rider ? mins(rider, pickup) : 5;
  return Math.ceil(Math.max(prepLeft, toPickup) + mins(pickup, drop));
}

export const orderJson = (o) => ({
  id: o.id, status: o.status, total: Number(o.total), payment_status: o.payment_status,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
  items: o.items, drop: { lat: o.drop_lat, lng: o.drop_lng }, created_at: o.created_at,
});

export async function snapshot(order) {
  const rider = order.rider_id ? await getPosition(order.rider_id) : null;
  return { order_id: order.id, status: order.status, rider_id: order.rider_id, rider_location: rider,
    eta_minutes: etaMinutes(order, rider) };
}

export async function publish(orderId, type) {
  const [order] = await q('SELECT * FROM orders WHERE id=$1', [orderId]);
  await redis.publish('order-events', JSON.stringify({ type, ...(await snapshot(order)) }));
}

// Keeps a per-rider set of carried orders, so location pings never touch Postgres.
export async function syncRiderOrders(riderId) {
  const rows = await q("SELECT id FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')", [riderId]);
  const key = `rider:${riderId}:orders`;
  const m = redis.multi().del(key);
  if (rows.length) m.sadd(key, ...rows.map((r) => r.id));
  await m.exec();
}
