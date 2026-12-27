import { Queue, Worker } from 'bullmq';
import { redis } from './redis.js';
import { q, tx } from './db.js';
import { nearestRiders, dropOffline } from './locations.js';
import { publish, syncRiderOrders } from './events.js';
import { fail } from './errors.js';
import config from './config.js';

export const queue = new Queue('dispatch', {
  connection: redis,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: 1000 },
});
export const enqueueDispatch = (orderId, delay = 0) => queue.add('dispatch', { orderId }, { delay });

// Creates at most one pending offer for a READY order. Safe to run any number of times.
export async function dispatchOrder(orderId) {
  const [order] = await q("SELECT * FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL", [orderId]);
  if (!order) return null;
  const nearby = await nearestRiders(order.pickup_lat, order.pickup_lng);

  return tx(async (t) => {
    const [o] = await t("SELECT id FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL FOR UPDATE", [orderId]);
    if (!o) return null;
    await t("UPDATE offers SET status='EXPIRED' WHERE order_id=$1 AND status='PENDING' AND expires_at<=clock_timestamp()", [orderId]);
    if ((await t("SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId])).length) return null;
    // Riders who already had a turn are skipped for two minutes.
    const tried = new Set((await t(
      "SELECT rider_id FROM offers WHERE order_id=$1 AND created_at > now() - interval '2 minutes'", [orderId]
    )).map((r) => r.rider_id));

    for (const riderId of nearby) {
      if (tried.has(riderId)) continue;
      // SKIP LOCKED: a rider being claimed by another dispatch is passed over, not waited for.
      const [rider] = await t("SELECT active, capacity FROM actors WHERE id=$1 AND role='rider' FOR UPDATE SKIP LOCKED", [riderId]);
      if (!rider) continue;
      // Pending offers count against capacity, so one rider is not flooded.
      const [{ n }] = await t("SELECT count(*)::int n FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>clock_timestamp()", [riderId]);
      if (rider.active + n >= rider.capacity) continue;
      const [offer] = await t(
        "INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1,$2, clock_timestamp() + make_interval(secs => $3)) RETURNING *",
        [orderId, riderId, config.offerSeconds]);
      return offer;
    }
    return null;
  });
}

export async function acceptOffer(riderId, offerId) {
  const [found] = await q('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
  if (!found) fail(404, 'OFFER_NOT_FOUND', 'No such offer for this rider');

  const orderId = await tx(async (t) => {
    // Lock order first, then rider: the same order everywhere, so no deadlocks.
    const [order] = await t('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [found.order_id]);
    const [offer] = await t('SELECT *, expires_at <= clock_timestamp() AS late FROM offers WHERE id=$1 FOR UPDATE', [offerId]);
    if (offer.status === 'ACCEPTED') return order.id; // a retry of a successful accept
    if (offer.status === 'EXPIRED' || offer.late) fail(409, 'OFFER_EXPIRED', 'The offer timed out');
    if (offer.status !== 'PENDING') fail(409, 'OFFER_CLOSED', 'The offer is no longer open');
    if (order.status !== 'READY' || order.rider_id) fail(409, 'ORDER_UNAVAILABLE', 'The order is no longer available');
    const claimed = await t('UPDATE actors SET active=active+1 WHERE id=$1 AND active<capacity RETURNING id', [riderId]);
    if (!claimed.length) fail(409, 'CAPACITY_FULL', 'Rider is at capacity');
    await t('UPDATE orders SET rider_id=$1, assigned_at=now() WHERE id=$2', [riderId, order.id]);
    await t("UPDATE offers SET status='ACCEPTED' WHERE id=$1", [offerId]);
    return order.id;
  });
  await syncRiderOrders(riderId);
  await publish(orderId, 'rider_assigned');
  return orderId;
}

// Safety net: re-queues any waiting order without a live offer, even after a crash or lost job.
async function sweep() {
  await dropOffline();
  await q("UPDATE offers SET status='EXPIRED' WHERE status='PENDING' AND expires_at<=clock_timestamp()");
  const waiting = await q(`SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM offers WHERE order_id=o.id AND status='PENDING') ORDER BY ready_at LIMIT 500`);
  for (const { id } of waiting) await enqueueDispatch(id);
}

export function startWorker() {
  const worker = new Worker('dispatch', async (job) => {
    const offer = await dispatchOrder(job.data.orderId);
    // Wake up again when the offer times out, to move to the next rider.
    if (offer) await enqueueDispatch(offer.order_id, config.offerSeconds * 1000 + 100);
  }, { connection: redis.duplicate(), concurrency: 10 });
  worker.on('failed', (_job, err) => console.error('dispatch failed:', err.message));
  const timer = setInterval(() => sweep().catch((e) => console.error('sweep:', e.message)), 3000);
  return async () => { clearInterval(timer); await worker.close(); };
}
