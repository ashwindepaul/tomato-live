// Needs a running server with ENABLE_EVAL_HOOKS=true and a fresh database and Redis.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, actors, readyOrder, pay, sleep, near } from '../scripts/lib.js';

const offersFor = async (r) => (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers;
const accept = (r, o) => api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token });

test('parallel accepts never exceed capacity or double assign', async () => {
  const a = await actors({ riders: 3, restaurants: 1, customers: 1 });
  const orders = await Promise.all(Array.from({ length: 10 }, () => readyOrder(a.customers[0], a.restaurants[0])));
  await sleep(5000);
  const offers = (await Promise.all(a.riders.map(async (r) => (await offersFor(r)).map((o) => [r, o])))).flat();
  assert.ok(offers.length > 0);
  assert.equal(new Set(offers.map(([, o]) => o.order_id)).size, offers.length, 'one live offer per order');
  // Each offer is accepted five times at once.
  await Promise.all(offers.flatMap(([r, o]) => Array.from({ length: 5 }, () => accept(r, o))));
  const counts = {};
  for (const { id } of orders) {
    const { body } = await api('GET', `/api/orders/${id}`, { token: a.customers[0].token });
    if (body.rider_id) counts[body.rider_id] = (counts[body.rider_id] || 0) + 1;
  }
  assert.ok(Object.values(counts).every((n) => n <= 2), JSON.stringify(counts));
});

test('webhook rejects forgery and ignores replays; state machine holds', async () => {
  const a = await actors({ restaurants: 1, customers: 1 });
  const [c, r] = [a.customers[0], a.restaurants[0]];
  const opts = { token: c.token, headers: { 'idempotency-key': 'same' }, body: { restaurant_id: r.id } };
  const [x, y] = await Promise.all([api('POST', '/api/orders', opts), api('POST', '/api/orders', opts)]);
  assert.equal(x.body.id, y.body.id);
  const set = (status) => api('POST', `/api/orders/${x.body.id}/status`, { token: r.token, body: { status } });
  assert.equal((await set('ACCEPTED')).status, 409);
  assert.equal((await pay(x.body.id, x.body.total, { secret: 'wrong' })).status, 401);
  assert.equal((await pay(x.body.id, x.body.total)).body.duplicate, false);
  assert.equal((await pay(x.body.id, x.body.total)).body.duplicate, true);
  assert.equal((await set('DELIVERED')).status, 409);
  assert.equal((await set('ACCEPTED')).status, 200);
});

test('accept after the timeout is refused', { timeout: 60000 }, async () => {
  // A separate location, so riders from other tests are out of range.
  const far = { lat: near.lat + 1, lng: near.lng };
  const a = await actors({ riders: 1, restaurants: 1, customers: 1, near: far });
  await readyOrder(a.customers[0], a.restaurants[0]);
  await sleep(1500);
  const [offer] = await offersFor(a.riders[0]);
  assert.ok(offer);
  await sleep(Number(process.env.OFFER_SECONDS || 30) * 1000);
  const res = await accept(a.riders[0], offer);
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'OFFER_EXPIRED');
});
