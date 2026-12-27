const e = process.env;
export default {
  port: Number(e.PORT || 3000),
  databaseUrl: e.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: e.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: e.JWT_SECRET || 'dev-only-secret',
  webhookSecret: e.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalHooks: e.ENABLE_EVAL_HOOKS === 'true',
  radiusKm: Number(e.DISPATCH_RADIUS_KM || 5),
  offerSeconds: Number(e.OFFER_SECONDS || 30),
  offlineSeconds: 60,
  adminEmail: e.ADMIN_EMAIL,
  adminPassword: e.ADMIN_PASSWORD,
  anthropicKey: e.ANTHROPIC_API_KEY,
  llmModel: e.LLM_MODEL || 'claude-haiku-5-5',
};
if (e.NODE_ENV === 'production' && !e.JWT_SECRET) throw new Error('JWT_SECRET is required');
