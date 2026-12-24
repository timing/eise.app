import { hmacSha256, safeEqual } from '../hmac.js';

export const ROLE_COOKIE = '_eise_role';
const DEFAULT_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30 days

export async function signRoleToken(secret, role, maxAgeSec = DEFAULT_MAX_AGE_SEC) {
  const exp = Math.floor(Date.now() / 1000) + maxAgeSec;
  const payload = `${role}.${exp}`;
  const sig = await hmacSha256(secret, payload);
  return `${payload}.${sig}`;
}

export async function verifyRoleToken(secret, token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [role, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return null;
  const expected = await hmacSha256(secret, `${role}.${exp}`);
  if (!safeEqual(sig, expected)) return null;
  return { role, exp };
}

export function roleCookieHeader(token, { domain = null, maxAgeSec = DEFAULT_MAX_AGE_SEC } = {}) {
  const parts = [
    `${ROLE_COOKIE}=${encodeURIComponent(token)}`,
    `Max-Age=${maxAgeSec}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
  ];
  if (domain) parts.push(`Domain=${domain}`);
  return parts.join('; ');
}
