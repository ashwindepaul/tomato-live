import { redis } from './redis.js';
import config from './config.js';

const GEO = 'riders:geo';   // current position of each online rider
const SEEN = 'riders:seen'; // rider id -> time of last ping (ms)

export async function savePing(riderId, lat, lng) {
  await redis.multi().geoadd(GEO, lng, lat, riderId).zadd(SEEN, Date.now(), riderId).exec();
}

export async function getPosition(riderId) {
  const [[, pos], [, seen]] = await redis.multi().geopos(GEO, riderId).zscore(SEEN, riderId).exec();
  if (!pos?.[0]) return null;
  return { lat: Number(pos[0][1]), lng: Number(pos[0][0]), seen_at: new Date(Number(seen)).toISOString() };
}

// Online riders within the radius, nearest first.
export async function nearestRiders(lat, lng) {
  const ids = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', config.radiusKm, 'km', 'ASC', 'COUNT', 500);
  if (!ids.length) return [];
  const seen = await redis.zmscore(SEEN, ...ids);
  const cutoff = Date.now() - config.offlineSeconds * 1000;
  return ids.filter((_, i) => Number(seen[i]) >= cutoff);
}

// Removes riders that have been silent too long.
export async function dropOffline() {
  const stale = await redis.zrangebyscore(SEEN, 0, Date.now() - config.offlineSeconds * 1000);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
}

export function distanceKm(a, b) {
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 +
    Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
