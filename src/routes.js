import { q } from './db.js';
import { redis } from './redis.js';
import { fail } from './errors.js';
import { register, login, requireRole } from './auth.js';
import { createOrder, changeStatus, assertCanSee } from './orders.js';
import { acceptOffer } from './dispatch.js';
import { savePing } from './locations.js';
import { orderJson, snapshot } from './events.js';
import { verifySignature, processPayment } from './payments.js';
import { ask, opsDelays } from './support.js';
import { track } from './realtime.js';
import config from './config.js';

const str = { type: 'string' };
const uuid = { type: 'string', format: 'uuid' };
const lat = { type: 'number', minimum: -90, maximum: 90 };
const lng = { type: 'number', minimum: -180, maximum: 180 };
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const point = obj({ lat, lng });
const byId = obj({ id: uuid });

export default async function routes(app) {
  const auth = (...roles) => ({ preHandler: requireRole(...roles) });
  const opts = (roles, schema, extra = {}) => ({ ...(roles && auth(...roles)),
    schema: { ...schema, ...(roles && { security: [{ bearer: [] }] }) }, ...extra });
  const limited = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  const token = (a) => app.jwt.sign({ sub: a.id, role: a.role });
  const self = (req) => { if (req.user.role !== 'admin' && req.user.sub !== req.params.id) fail(403, 'FORBIDDEN', 'Not your rider account'); };

  app.get('/', async () => ({ service: 'tomato-live', docs: '/docs' }));
  app.get('/health', async () => { await q('SELECT 1'); await redis.ping(); return { ok: true }; });

  const creds = { email: { type: 'string', format: 'email' }, password: { type: 'string', minLength: 8 } };
  app.post('/api/auth/register', opts(null, { body: obj(
    { ...creds, role: { enum: ['customer', 'restaurant', 'rider'] }, lat, lng }, ['email', 'password', 'role']) }, limited),
    async (req, reply) => { const a = await register(req.body); return reply.code(201).send({ ...a, token: token(a) }); });
  app.post('/api/auth/login', opts(null, { body: obj(creds) }, limited),
    async (req) => { const a = await login(req.body); return { ...a, token: token(a) }; });

  app.post('/api/orders', opts(['customer'], {
    headers: obj({ 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } }),
    body: obj({ restaurant_id: uuid, drop: point, location: point,
      items: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', properties: {
        name: str, qty: { type: 'integer', minimum: 1 }, quantity: { type: 'integer', minimum: 1 }, price: { type: 'number', minimum: 0 } } } } },
      ['restaurant_id']),
  }), async (req, reply) => {
    const { order, created } = await createOrder(req.user, req.headers['idempotency-key'], req.body);
    return reply.code(created ? 201 : 200).send(orderJson(order));
  });

  app.get('/api/orders/:id', opts([], { params: byId }), async (req) => {
    const [o] = await q('SELECT * FROM orders WHERE id=$1', [req.params.id]);
    assertCanSee(o, req.user);
    const { rider_location, eta_minutes } = await snapshot(o);
    return { ...orderJson(o), rider_location, eta_minutes };
  });
  app.get('/api/orders/:id/track', opts([], { params: byId }), track);

  app.post('/api/orders/:id/status', opts([], { params: byId,
    body: obj({ status: { enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } }) }),
    async (req) => orderJson(await changeStatus(req.params.id, req.user, req.body.status)));

  app.post('/api/riders/:id/location', opts(['rider', 'admin'], { params: byId, body: point }), async (req) => {
    self(req);
    await savePing(req.params.id, req.body.lat, req.body.lng);
    // Push the new position to anyone tracking this rider's orders.
    for (const orderId of await redis.smembers(`rider:${req.params.id}:orders`)) {
      const [o] = await q('SELECT * FROM orders WHERE id=$1', [orderId]);
      await redis.publish('order-events', JSON.stringify({ type: 'location', ...(await snapshot(o)) }));
    }
    return { ok: true };
  });

  app.get('/api/riders/:id/offers', opts(['rider', 'admin'], { params: byId }), async (req) => {
    self(req);
    return { offers: await q(`SELECT id AS offer_id, order_id, expires_at FROM offers
      WHERE rider_id=$1 AND status='PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`, [req.params.id]) };
  });
  app.post('/api/riders/:id/offers/:offerId/accept', opts(['rider', 'admin'], { params: obj({ id: uuid, offerId: uuid }) }),
    async (req) => { self(req); const orderId = await acceptOffer(req.params.id, req.params.offerId); return { accepted: true, order_id: orderId }; });

  app.post('/api/payments/webhook', opts(null, {}, { preValidation: async (req) => verifySignature(req.headers['x-signature'], req.rawBody) }),
    async (req) => {
      const e = req.body;
      if (typeof e?.id !== 'string' || e.type !== 'payment.succeeded' || typeof e.data?.amount !== 'number'
        || !/^[0-9a-f-]{36}$/i.test(e.data?.order_id)) fail(400, 'VALIDATION_ERROR', 'Invalid event');
      return processPayment(e);
    });

  app.post('/api/support/ask', opts(['customer', 'admin'], {
    body: obj({ question: { type: 'string', minLength: 1, maxLength: 500 }, order_id: uuid }, ['question']) }, limited),
    async (req) => ask(req.user, req.body));
  app.get('/api/ops/delays', opts(['admin'], {}), async () => ({ delays: await opsDelays() }));

  if (config.evalHooks) {
    const count = { type: 'integer', minimum: 0, maximum: 500, default: 0 };
    app.post('/api/eval/actors', opts(null, { body: obj(
      { riders: count, restaurants: count, customers: count, near: point, rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 } }, ['near']) }),
      async (req) => {
        const { near, rider_capacity: capacity } = req.body;
        const make = async (role, n) => {
          const out = [];
          for (let i = 0; i < n; i++) {
            const pos = { lat: near.lat + (Math.random() - 0.5) / 100, lng: near.lng + (Math.random() - 0.5) / 100 };
            const [a] = await q('INSERT INTO actors (role, lat, lng, capacity) VALUES ($1,$2,$3,$4) RETURNING id, role',
              [role, pos.lat, pos.lng, capacity]);
            if (role === 'rider') await savePing(a.id, pos.lat, pos.lng);
            out.push({ id: a.id, token: token(a), ...(role === 'rider' && { capacity }) });
          }
          return out;
        };
        return { riders: await make('rider', req.body.riders), restaurants: await make('restaurant', req.body.restaurants),
          customers: await make('customer', req.body.customers) };
      });
  }
}
