import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { q } from './db.js';
import { fail } from './errors.js';

export function hashPassword(pw, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
}
const matches = (pw, stored) => timingSafeEqual(Buffer.from(hashPassword(pw, stored.split(':')[0])), Buffer.from(stored));

export async function register({ email, password, role, lat, lng }) {
  const [a] = await q(`INSERT INTO actors (role, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (email) DO NOTHING RETURNING id, role`, [role, email.toLowerCase(), hashPassword(password), lat, lng]);
  if (!a) fail(409, 'EMAIL_TAKEN', 'Email is already registered');
  return a;
}

export async function login({ email, password }) {
  const [a] = await q('SELECT * FROM actors WHERE email=$1', [email.toLowerCase()]);
  if (!a || !matches(password, a.password_hash)) fail(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  return { id: a.id, role: a.role };
}

export async function ensureAdmin(email, password) {
  if (email && password) await q(`INSERT INTO actors (role, email, password_hash) VALUES ('admin',$1,$2)
    ON CONFLICT (email) DO NOTHING`, [email.toLowerCase(), hashPassword(password)]);
}

export const requireRole = (...roles) => async (req) => {
  if (req.query?.token && !req.headers.authorization) req.headers.authorization = `Bearer ${req.query.token}`;
  try { await req.jwtVerify(); } catch { fail(401, 'UNAUTHORIZED', 'Valid token required'); }
  if (roles.length && !roles.includes(req.user.role)) fail(403, 'FORBIDDEN', 'Your role cannot do this');
};
