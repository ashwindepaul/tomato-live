// 100 moving riders, 200 orders. Run: BASE_URL=... node scripts/simulate.js
import { api, actors, readyOrder, sleep, near } from './lib.js';

const a = await actors({ riders: 100, restaurants: 10, customers: 20 });
const pos = new Map(a.riders.map((r) => [r.id, { ...near }]));
const done = new Set();
let running = true;

async function ride(rider) {
  const carrying = [];
  for (let tick = 0; running; tick++) {
    const p = pos.get(rider.id);
    if (tick % 5 === 0) {
      p.lat += (Math.random() - 0.5) / 1000; p.lng += (Math.random() - 0.5) / 1000;
      await api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: p });
    }
    const { body } = await api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    for (const o of body?.offers || []) {
      const res = await api('POST', `/api/riders/${rider.id}/offers/${o.offer_id}/accept`, { token: rider.token });
      if (res.status === 200) carrying.push({ id: o.order_id, at: tick });
    }
    while (carrying.length && tick - carrying[0].at >= 5) {
      const { id } = carrying.shift();
      for (const status of ['PICKED_UP', 'DELIVERED'])
        await api('POST', `/api/orders/${id}/status`, { token: rider.token, body: { status } });
      done.add(id);
    }
    await sleep(1000);
  }
}

const riders = a.riders.map(ride);
const start = Date.now();
for (let i = 0; i < 200; i += 10) {
  await Promise.all(Array.from({ length: 10 }, (_, j) => readyOrder(a.customers[(i + j) % 20], a.restaurants[(i + j) % 10])));
  await sleep(3000);
}
while (done.size < 200 && Date.now() - start < 180000) await sleep(1000);
running = false;
await Promise.all(riders);
console.log(`delivered ${done.size}/200 in ${Math.round((Date.now() - start) / 1000)}s`);
