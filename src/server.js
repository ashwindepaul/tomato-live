import { buildApp } from './app.js';
import { migrate } from './db.js';
import { ensureAdmin } from './auth.js';
import { startRealtime, closeStreams } from './realtime.js';
import { startWorker } from './dispatch.js';
import config from './config.js';

await migrate();
await ensureAdmin(config.adminEmail, config.adminPassword);
await startRealtime();
const app = await buildApp();
const stopWorker = process.env.RUN_WORKER === 'false' ? null : startWorker();
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`listening on ${config.port}`);

process.on('SIGTERM', async () => {
  closeStreams();
  await stopWorker?.();
  await app.close();
  process.exit(0);
});
