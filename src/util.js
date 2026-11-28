// 共用小工具

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const SECURITY_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: SECURITY_HEADERS });

export const now = () => new Date().toISOString();
export const uuid = () => crypto.randomUUID();
export const csv = (s) => String(s || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

export function str(v, field, { max = 200, required = true } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, `缺少欄位：${field}`);
    return null;
  }
  if (typeof v !== 'string') throw new HttpError(400, `欄位格式錯誤：${field}`);
  const t = v.trim();
  if (required && !t) throw new HttpError(400, `缺少欄位：${field}`);
  if (t.length > max) throw new HttpError(400, `欄位太長：${field}`);
  return t;
}

export function auditStmt(db, ctx, { org_id, action, entity, entity_id, before, after }) {
  return db.prepare(
    `INSERT INTO audit_log (org_id, actor_id, actor_email, action, entity, entity_id, before_json, after_json, ip)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).bind(org_id ?? null, ctx.user?.id ?? null, ctx.user?.email ?? null, action, entity, entity_id ?? null,
    before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, ctx.ip ?? null);
}

