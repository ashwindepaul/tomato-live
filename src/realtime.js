import { subscriber } from './redis.js';
import { q } from './db.js';
import { snapshot } from './events.js';
import { assertCanSee } from './orders.js';

const clients = new Map(); // order id -> open SSE responses
const send = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

// One Redis subscription per instance, fanned out to local connections.
export async function startRealtime() {
  await subscriber.subscribe('order-events');
  subscriber.on('message', (_channel, message) => {
    const event = JSON.parse(message);
    for (const res of clients.get(event.order_id) || []) send(res, event.type, event);
  });
}

export async function track(req, reply) {
  const [order] = await q('SELECT * FROM orders WHERE id=$1', [req.params.id]);
  assertCanSee(order, req.user);
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache',
    connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*' });
  if (!clients.has(order.id)) clients.set(order.id, new Set());
  clients.get(order.id).add(res);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  res.on('close', () => {
    clearInterval(beat);
    clients.get(order.id)?.delete(res);
    if (!clients.get(order.id)?.size) clients.delete(order.id);
  });
  send(res, 'snapshot', await snapshot(order));
}

export function closeStreams() {
  for (const set of clients.values()) for (const res of set) res.end();
}
