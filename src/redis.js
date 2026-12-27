import Redis from 'ioredis';
import config from './config.js';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null, family: 0 });
export const subscriber = redis.duplicate();
