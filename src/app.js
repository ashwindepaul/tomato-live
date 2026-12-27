import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import config from './config.js';
import routes from './routes.js';

export async function buildApp() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'warn' }, trustProxy: true });
  // Keep the raw text: the webhook signature is computed over the exact bytes sent.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body;
    try { done(null, body ? JSON.parse(body) : {}); }
    catch { done(Object.assign(new Error('Body is not valid JSON'), { statusCode: 400 })); }
  });
  app.setErrorHandler((err, req, reply) => {
    let status = err.status || err.statusCode || 500;
    let code = err.code || 'BAD_REQUEST';
    if (err.validation) { status = 400; code = 'VALIDATION_ERROR'; }
    if (status === 429) code = 'RATE_LIMITED';
    if (status >= 500) { req.log.error(err); code = 'INTERNAL_ERROR'; }
    reply.code(status).send({ error: { code, message: status >= 500 ? 'Something went wrong' : err.message } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'No such route' } }));
  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: '7d' } });
  await app.register(rateLimit, { global: false });
  await app.register(swagger, { openapi: { info: { title: 'Tomato Live', version: '1.0.0' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } } } });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(routes);
  return app;
}
