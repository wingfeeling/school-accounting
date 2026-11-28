// 驗證 Firebase 登入憑證（ID token）
// 規格：https://firebase.google.com/docs/auth/admin/verify-id-tokens
// 不依賴任何套件，直接用 Workers 內建的 WebCrypto 驗 RS256 簽章。

const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const CLOCK_SKEW_SEC = 60;

let cachedKeys = null; // { keys: Map<kid, CryptoKey>, expires: number }

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(part) {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(part)));
}

async function getGoogleKeys() {
  const now = Date.now();
  if (cachedKeys && cachedKeys.expires > now) return cachedKeys.keys;
  const res = await fetch(JWKS_URL);
  if (!res.ok) throw new AuthError('無法取得 Google 公鑰', 503);
  const maxAge = Number((res.headers.get('cache-control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
  const { keys } = await res.json();
  const map = new Map();
  for (const jwk of keys) {
    const key = await crypto.subtle.importKey(
      'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    map.set(jwk.kid, key);
  }
  cachedKeys = { keys: map, expires: now + maxAge * 1000 };
  return map;
}

export class AuthError extends Error {
  constructor(message, status = 401) { super(message); this.status = status; }
}

/**
 * 驗證 token，成功回傳 { uid, email, name }。
 * getKeys 可注入，方便測試；正式環境用 Google 公鑰。
 */
export async function verifyFirebaseToken(token, projectId, getKeys = getGoogleKeys) {
  if (!projectId) throw new AuthError('伺服器未設定 FIREBASE_PROJECT_ID', 500);
  const parts = (token || '').split('.');
  if (parts.length !== 3) throw new AuthError('登入憑證格式錯誤');

  let header, payload;
  try { header = decodeJson(parts[0]); payload = decodeJson(parts[1]); }
  catch { throw new AuthError('登入憑證格式錯誤'); }

  if (header.alg !== 'RS256') throw new AuthError('登入憑證演算法錯誤');
  const keys = await getKeys();
  const key = keys.get(header.kid);
  if (!key) throw new AuthError('登入憑證金鑰無效，請重新登入');

  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new AuthError('登入憑證簽章無效');

  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw new AuthError('登入憑證不屬於本系統');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new AuthError('登入憑證發行者錯誤');
  if (typeof payload.exp !== 'number' || payload.exp < now - CLOCK_SKEW_SEC) throw new AuthError('登入已過期，請重新登入');
  if (typeof payload.iat !== 'number' || payload.iat > now + CLOCK_SKEW_SEC) throw new AuthError('登入憑證時間錯誤');
  if (typeof payload.auth_time === 'number' && payload.auth_time > now + CLOCK_SKEW_SEC) throw new AuthError('登入憑證時間錯誤');
  if (!payload.sub) throw new AuthError('登入憑證缺少使用者');
  if (!payload.email || payload.email_verified !== true) throw new AuthError('此帳號的 email 尚未驗證');
  if (payload.firebase?.sign_in_provider !== 'google.com') throw new AuthError('請使用學校 Google 帳號登入');

  return { uid: payload.sub, email: String(payload.email).toLowerCase(), name: payload.name || null };
}

export function emailDomain(email) {
  return String(email).toLowerCase().split('@').pop();
}

export function domainAllowed(email, allowedDomains) {
  const d = emailDomain(email);
  return String(allowedDomains || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    .includes(d);
}
