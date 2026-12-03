// 後端 API（Cloudflare Worker）
// 每個請求：驗證 Google 登入 → 找出核准名單裡的使用者 → 依學校與角色檢查權限。

import { AuthError, verifyFirebaseToken, domainAllowed } from './auth.js';
import { buildTemplate, TEMPLATE_NAME } from './coa-private-school.js';
import { HttpError, json, now, uuid, csv, str, auditStmt } from './util.js';
import * as V from './vouchers.js';
import * as R from './reports.js';
import { financialStatements } from './statements.js';
import * as I from './imports.js';
import * as C from './coa-import.js';
import * as P from './parties.js';
import { ensureSchema } from './schema.js';

export const ROLES = {
  admin: '系統管理員',
  accountant: '會計',
  cashier: '出納',
  approver: '主管（核章）',
  viewer: '檢視',
};

// 權限表
const PERMS = {
  'reports.read': ['admin', 'accountant', 'cashier', 'approver', 'viewer'],
  'vouchers.read': ['admin', 'accountant', 'cashier', 'approver', 'viewer'],
  'vouchers.write': ['admin', 'accountant', 'cashier'],   // 製票、修改草稿、送審、作廢草稿
  'vouchers.approve': ['admin', 'approver'],              // 核准過帳、退回、沖銷
  'accounts.read': ['admin', 'accountant', 'cashier', 'approver', 'viewer'],
  'accounts.write': ['admin', 'accountant'],
  'members.manage': ['admin'],
  'org.settings': ['admin'],
  'audit.read': ['admin', 'accountant', 'approver'],
  'imports.manage': ['admin'],                            // 匯入會直接過帳，只開放系統管理員
  'parties.read': ['admin', 'accountant', 'cashier', 'approver', 'viewer'],
  'parties.write': ['admin', 'accountant'],               // 新增、修改、停用、匯入客戶供應商
};

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
function domains(v) {
  const list = csv(str(v, 'allowed_domains', { max: 500 }));
  if (!list.length || !list.every((d) => DOMAIN_RE.test(d))) throw new HttpError(400, '允許的網域格式錯誤');
  return list.join(',');
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------- 登入與使用者 ----------

async function loadUser(env, db, identity) {
  const superAdmins = csv(env.SUPER_ADMIN_EMAILS);
  let user = await db.prepare('SELECT * FROM users WHERE email = ?').bind(identity.email).first();

  if (!user && superAdmins.includes(identity.email)) {
    // 第一次啟用：環境設定裡的平台管理員自動建立帳號
    const id = uuid();
    await db.prepare('INSERT INTO users (id, email, display_name, firebase_uid, is_super_admin) VALUES (?,?,?,?,1)')
      .bind(id, identity.email, identity.name, identity.uid).run();
    user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  }
  if (!user) throw new HttpError(403, '此帳號不在核准名單中，請聯絡系統管理員');

  if (user.firebase_uid && user.firebase_uid !== identity.uid) {
    throw new HttpError(403, '此帳號的登入身分與系統紀錄不符，請聯絡系統管理員');
  }
  const isSuper = superAdmins.includes(identity.email) ? 1 : 0;
  await db.prepare(
    'UPDATE users SET firebase_uid = ?, display_name = COALESCE(?, display_name), last_login_at = ?, is_super_admin = ? WHERE id = ?'
  ).bind(identity.uid, identity.name, now(), isSuper, user.id).run();
  return { ...user, firebase_uid: identity.uid, is_super_admin: isSuper };
}

async function orgAccess(db, ctx, orgId) {
  const org = await db.prepare('SELECT * FROM orgs WHERE id = ?').bind(orgId).first();
  if (!org) throw new HttpError(404, '找不到這所學校');
  if (ctx.user.is_super_admin) return { org, role: 'admin' };
  if (!org.is_active) throw new HttpError(403, '這所學校的帳號已停用');
  const m = await db.prepare('SELECT role, is_active FROM memberships WHERE org_id = ? AND user_id = ?')
    .bind(orgId, ctx.user.id).first();
  if (!m || !m.is_active) throw new HttpError(403, '你沒有這所學校的使用權限');
  // 兩道檢查：在名單內，且 email 屬於學校允許的網域
  if (!domainAllowed(ctx.user.email, org.allowed_domains)) throw new HttpError(403, '帳號網域不符合這所學校的設定');
  return { org, role: m.role };
}

function need(role, perm) {
  if (!PERMS[perm].includes(role)) throw new HttpError(403, '你的角色沒有這項權限');
}

async function me(db, ctx) {
  const rows = ctx.user.is_super_admin
    ? (await db.prepare(`SELECT id, name, short_name, 'admin' AS role FROM orgs ORDER BY created_at`).all()).results
    : (await db.prepare(
      `SELECT o.id, o.name, o.short_name, m.role, o.allowed_domains FROM memberships m JOIN orgs o ON o.id = m.org_id
       WHERE m.user_id = ? AND m.is_active = 1 AND o.is_active = 1 ORDER BY o.created_at`
    ).bind(ctx.user.id).all()).results.filter((o) => domainAllowed(ctx.user.email, o.allowed_domains))
      .map(({ allowed_domains, ...o }) => o);
  return {
    user: { id: ctx.user.id, email: ctx.user.email, display_name: ctx.user.display_name, is_super_admin: !!ctx.user.is_super_admin },
    orgs: rows,
    roles: ROLES,
  };
}

// ---------- 學校 ----------

async function createOrg(db, ctx, body) {
  if (!ctx.user.is_super_admin) throw new HttpError(403, '只有平台管理員可以新增學校');
  const id = uuid();
  const org = {
    id,
    name: str(body.name, 'name'),
    short_name: str(body.short_name, 'short_name', { max: 50, required: false }),
    allowed_domains: domains(body.allowed_domains),
    fiscal_year_start_month: Number(body.fiscal_year_start_month ?? 8),
  };
  if (!Number.isInteger(org.fiscal_year_start_month) || org.fiscal_year_start_month < 1 || org.fiscal_year_start_month > 12) {
    throw new HttpError(400, '會計年度起始月份需介於 1 到 12');
  }
  const stmts = [
    db.prepare('INSERT INTO orgs (id, name, short_name, allowed_domains, fiscal_year_start_month, created_by) VALUES (?,?,?,?,?,?)')
      .bind(org.id, org.name, org.short_name, org.allowed_domains, org.fiscal_year_start_month, ctx.user.id),
    auditStmt(db, ctx, { org_id: id, action: 'create', entity: 'org', entity_id: id, after: org }),
  ];

  let seeded = 0;
  if (body.seed_template !== false) {
    const idByCode = {}; const levelByCode = {};
    for (const a of buildTemplate()) {
      idByCode[a.code] = uuid();
      levelByCode[a.code] = a.parent_code ? levelByCode[a.parent_code] + 1 : 1;
      stmts.push(db.prepare(
        `INSERT INTO accounts (id, org_id, code, name, category, normal_balance, parent_id, level, is_postable, is_system, description)
         VALUES (?,?,?,?,?,?,?,?,?,1,?)`
      ).bind(idByCode[a.code], id, a.code, a.name, a.category, a.normal_balance,
        a.parent_code ? idByCode[a.parent_code] : null, levelByCode[a.code], a.is_postable, a.description));
      seeded++;
    }
    stmts.push(auditStmt(db, ctx, { org_id: id, action: 'seed', entity: 'accounts', after: { template: TEMPLATE_NAME, count: seeded } }));
  }
  await db.batch(stmts); // 全部成功或全部失敗

  if (body.admin_email) await addMember(db, ctx, org, { email: body.admin_email, role: 'admin' });
  return { org, seeded_accounts: seeded };
}

async function updateOrg(db, ctx, org, body) {
  const after = { ...org };
  if (body.name !== undefined) after.name = str(body.name, 'name');
  if (body.short_name !== undefined) after.short_name = str(body.short_name, 'short_name', { max: 50, required: false });
  if (body.fiscal_year_start_month !== undefined) {
    const m = Number(body.fiscal_year_start_month);
    if (!Number.isInteger(m) || m < 1 || m > 12) throw new HttpError(400, '會計年度起始月份需介於 1 到 12');
    after.fiscal_year_start_month = m;
  }
  if (body.require_separate_approver !== undefined) after.require_separate_approver = body.require_separate_approver ? 1 : 0;
  // 網域和啟用狀態影響誰能登入，只開放給平台管理員
  if (body.allowed_domains !== undefined || body.is_active !== undefined) {
    if (!ctx.user.is_super_admin) throw new HttpError(403, '只有平台管理員可以修改允許網域或停用學校');
    if (body.allowed_domains !== undefined) after.allowed_domains = domains(body.allowed_domains);
    if (body.is_active !== undefined) after.is_active = body.is_active ? 1 : 0;
  }
  await db.batch([
    db.prepare('UPDATE orgs SET name=?, short_name=?, allowed_domains=?, fiscal_year_start_month=?, is_active=?, require_separate_approver=? WHERE id=?')
      .bind(after.name, after.short_name, after.allowed_domains, after.fiscal_year_start_month, after.is_active, after.require_separate_approver, org.id),
    auditStmt(db, ctx, { org_id: org.id, action: 'update', entity: 'org', entity_id: org.id, before: org, after }),
  ]);
  return after;
}

// ---------- 成員（核准名單） ----------

async function listMembers(db, orgId) {
  return (await db.prepare(
    `SELECT u.id AS user_id, u.email, u.display_name, u.last_login_at, m.role, m.is_active, m.created_at
     FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY m.is_active DESC, u.email`
  ).bind(orgId).all()).results;
}

async function addMember(db, ctx, org, body) {
  const email = str(body.email, 'email').toLowerCase();
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'email 格式錯誤');
  if (!ROLES[body.role]) throw new HttpError(400, '角色不正確');
  if (!domainAllowed(email, org.allowed_domains)) {
    throw new HttpError(400, `只能加入 ${org.allowed_domains} 網域的帳號`);
  }
  let user = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  const stmts = [];
  if (!user) {
    user = { id: uuid() };
    stmts.push(db.prepare('INSERT INTO users (id, email) VALUES (?,?)').bind(user.id, email));
  }
  const existing = await db.prepare('SELECT * FROM memberships WHERE org_id=? AND user_id=?').bind(org.id, user.id).first();
  if (existing) throw new HttpError(409, '這個帳號已經在名單中，請直接修改角色');
  stmts.push(
    db.prepare('INSERT INTO memberships (org_id, user_id, role, created_by) VALUES (?,?,?,?)').bind(org.id, user.id, body.role, ctx.user.id),
    auditStmt(db, ctx, { org_id: org.id, action: 'create', entity: 'membership', entity_id: user.id, after: { email, role: body.role } }),
  );
  await db.batch(stmts);
  return { user_id: user.id, email, role: body.role, is_active: 1 };
}

async function updateMember(db, ctx, org, userId, body) {
  const before = await db.prepare(
    'SELECT m.*, u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id=? AND m.user_id=?'
  ).bind(org.id, userId).first();
  if (!before) throw new HttpError(404, '找不到這位成員');
  const after = { ...before };
  if (body.role !== undefined) {
    if (!ROLES[body.role]) throw new HttpError(400, '角色不正確');
    after.role = body.role;
  }
  if (body.is_active !== undefined) after.is_active = body.is_active ? 1 : 0;

  // 不能讓學校沒有任何管理員
  const losingAdmin = before.role === 'admin' && before.is_active && (after.role !== 'admin' || !after.is_active);
  if (losingAdmin) {
    const { n } = await db.prepare("SELECT COUNT(*) AS n FROM memberships WHERE org_id=? AND role='admin' AND is_active=1")
      .bind(org.id).first();
    if (n <= 1) throw new HttpError(400, '這是學校最後一位系統管理員，請先指派另一位管理員');
  }
  await db.batch([
    db.prepare('UPDATE memberships SET role=?, is_active=? WHERE org_id=? AND user_id=?').bind(after.role, after.is_active, org.id, userId),
    auditStmt(db, ctx, { org_id: org.id, action: 'update', entity: 'membership', entity_id: userId,
      before: { email: before.email, role: before.role, is_active: before.is_active },
      after: { email: after.email, role: after.role, is_active: after.is_active } }),
  ]);
  return { user_id: userId, email: after.email, role: after.role, is_active: after.is_active };
}

// ---------- 會計科目 ----------

async function listAccounts(db, orgId) {
  return (await db.prepare(
    `SELECT id, code, name, category, normal_balance, parent_id, level, is_postable, is_active, is_system, description
     FROM accounts WHERE org_id = ? ORDER BY code`
  ).bind(orgId).all()).results;
}

async function createAccount(db, ctx, org, body) {
  const code = str(body.code, 'code', { max: 20 });
  if (!/^\d+$/.test(code)) throw new HttpError(400, '科目代碼只能是數字');
  const name = str(body.name, 'name', { max: 100 });
  const parentId = str(body.parent_id, 'parent_id');
  const parent = await db.prepare('SELECT * FROM accounts WHERE id=? AND org_id=?').bind(parentId, org.id).first();
  if (!parent) throw new HttpError(400, '找不到上層科目');
  if (!parent.is_active) throw new HttpError(400, '上層科目已停用');
  if (!code.startsWith(parent.code) || code.length <= parent.code.length) {
    throw new HttpError(400, `科目代碼必須以上層代碼 ${parent.code} 開頭，且比它長`);
  }
  const dup = await db.prepare('SELECT 1 FROM accounts WHERE org_id=? AND code=?').bind(org.id, code).first();
  if (dup) throw new HttpError(409, `科目代碼 ${code} 已經存在`);

  const normal = body.normal_balance ?? parent.normal_balance;
  if (!['debit', 'credit'].includes(normal)) throw new HttpError(400, '正常餘額需為借或貸');
  const acc = {
    id: uuid(), org_id: org.id, code, name,
    category: parent.category, normal_balance: normal,
    parent_id: parent.id, level: parent.level + 1,
    is_postable: body.is_postable === false ? 0 : 1,
    description: str(body.description, 'description', { max: 300, required: false }),
  };
  const stmts = [];
  if (parent.is_postable && (await V.accountUsage(db, parent.id)).used) {
    throw new HttpError(400, `${parent.code} ${parent.name} 已經有傳票使用，不能再加子科目（會變成統制科目）。請另外新增同層科目`);
  }
  if (parent.is_postable) {
    // 上層原本是明細科目，加了子科目就變成統制科目（第二階段：有分錄的科目不允許）
    stmts.push(db.prepare('UPDATE accounts SET is_postable=0, updated_at=? WHERE id=?').bind(now(), parent.id));
    stmts.push(auditStmt(db, ctx, { org_id: org.id, action: 'update', entity: 'account', entity_id: parent.id,
      before: { code: parent.code, name: parent.name, is_postable: 1 }, after: { code: parent.code, name: parent.name, is_postable: 0, reason: `因新增子科目 ${code} 改為統制科目` } }));
  }
  stmts.push(
    db.prepare(`INSERT INTO accounts (id, org_id, code, name, category, normal_balance, parent_id, level, is_postable, description)
                VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .bind(acc.id, acc.org_id, acc.code, acc.name, acc.category, acc.normal_balance, acc.parent_id, acc.level, acc.is_postable, acc.description),
    auditStmt(db, ctx, { org_id: org.id, action: 'create', entity: 'account', entity_id: acc.id, after: acc }),
  );
  await db.batch(stmts);
  return { ...acc, is_active: 1, is_system: 0 };
}

async function updateAccount(db, ctx, org, id, body) {
  const before = await db.prepare('SELECT * FROM accounts WHERE id=? AND org_id=?').bind(id, org.id).first();
  if (!before) throw new HttpError(404, '找不到這個科目');
  if (body.code !== undefined && body.code !== before.code) throw new HttpError(400, '科目代碼建立後不能修改，請新增科目並停用舊的');
  const after = { ...before };
  if (body.name !== undefined) after.name = str(body.name, 'name', { max: 100 });
  if (body.description !== undefined) after.description = str(body.description, 'description', { max: 300, required: false });
  if (body.normal_balance !== undefined) {
    if (!['debit', 'credit'].includes(body.normal_balance)) throw new HttpError(400, '正常餘額需為借或貸');
    after.normal_balance = body.normal_balance;
  }
  const { n: activeChildren } = await db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE parent_id=? AND is_active=1').bind(id).first();
  if (body.is_postable !== undefined) {
    after.is_postable = body.is_postable ? 1 : 0;
    if (after.is_postable && activeChildren > 0) throw new HttpError(400, '有子科目的科目不能設為明細科目');
    if (!after.is_postable && before.is_postable && (await V.accountUsage(db, id)).used) {
      throw new HttpError(400, '這個科目已經有傳票使用，不能改成統制科目');
    }
  }
  if (body.is_active !== undefined) {
    after.is_active = body.is_active ? 1 : 0;
    if (!after.is_active && activeChildren > 0) throw new HttpError(400, '請先停用所有子科目');
    if (after.is_active && before.parent_id) {
      const p = await db.prepare('SELECT is_active FROM accounts WHERE id=?').bind(before.parent_id).first();
      if (!p.is_active) throw new HttpError(400, '上層科目已停用，請先啟用上層科目');
    }
    if (!after.is_active && before.level === 1) throw new HttpError(400, '最上層的五大類科目不能停用');
    if (!after.is_active && before.is_active) {
      const { balance } = await V.accountUsage(db, id);
      if (balance !== 0) throw new HttpError(400, `這個科目還有餘額 ${Math.abs(balance).toLocaleString()} 元，請先轉出餘額再停用`);
    }
  }
  after.updated_at = now();
  await db.batch([
    db.prepare('UPDATE accounts SET name=?, description=?, normal_balance=?, is_postable=?, is_active=?, updated_at=? WHERE id=?')
      .bind(after.name, after.description, after.normal_balance, after.is_postable, after.is_active, after.updated_at, id),
    auditStmt(db, ctx, { org_id: org.id, action: 'update', entity: 'account', entity_id: id, before, after }),
  ]);
  return after;
}

async function listAudit(db, orgId, url) {
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
  const before = Number(url.searchParams.get('before_id')) || Number.MAX_SAFE_INTEGER;
  return (await db.prepare(
    `SELECT a.*, v.number AS voucher_number, v.description AS voucher_description
     FROM audit_log a LEFT JOIN vouchers v ON a.entity = 'voucher' AND v.id = a.entity_id AND v.org_id = a.org_id
     WHERE a.org_id=? AND a.id < ? ORDER BY a.id DESC LIMIT ?`
  ).bind(orgId, before, limit).all()).results;
}

// ---------- 路由 ----------

export function createApp({ verify = verifyFirebaseToken } = {}) {
  return async function handle(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const method = request.method;
    const db = env.DB;

    try {
      if (path === '/api/config' && method === 'GET') {
        return json({
          firebase: { apiKey: env.FIREBASE_API_KEY, authDomain: env.FIREBASE_AUTH_DOMAIN, projectId: env.FIREBASE_PROJECT_ID },
          login_hint_domain: env.LOGIN_HINT_DOMAIN || null,
        });
      }

      await ensureSchema(db); // 第一次使用或改版時自動建立／升級資料表
      const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      if (!token) throw new AuthError('請先登入');
      const identity = await verify(token, env.FIREBASE_PROJECT_ID);
      const ctx = { ip: request.headers.get('cf-connecting-ip') };
      ctx.user = await loadUser(env, db, identity);

      let body = {};
      if (['POST', 'PATCH', 'PUT'].includes(method)) {
        if (!(request.headers.get('content-type') || '').includes('application/json')) throw new HttpError(415, '需要 JSON 格式');
        try { body = await request.json(); } catch { throw new HttpError(400, 'JSON 格式錯誤'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'JSON 格式錯誤');
      }

      if (path === '/api/me' && method === 'GET') return json(await me(db, ctx));

      if (path === '/api/orgs') {
        if (method === 'POST') return json(await createOrg(db, ctx, body), 201);
        if (method === 'GET') {
          if (!ctx.user.is_super_admin) throw new HttpError(403, '只有平台管理員可以查看所有學校');
          return json((await db.prepare('SELECT * FROM orgs ORDER BY created_at').all()).results);
        }
      }

      const m = path.match(/^\/api\/orgs\/([^/]+)(?:\/(members|accounts|audit)(?:\/([^/]+))?)?$/);
      if (m) {
        const [, orgId, sub, subId] = m;
        const { org, role } = await orgAccess(db, ctx, orgId);

        if (!sub) {
          if (method === 'GET') return json({ ...org, my_role: role });
          if (method === 'PATCH') { need(role, 'org.settings'); return json(await updateOrg(db, ctx, org, body)); }
        }
        if (sub === 'members') {
          need(role, 'members.manage');
          if (!subId && method === 'GET') return json(await listMembers(db, org.id));
          if (!subId && method === 'POST') return json(await addMember(db, ctx, org, body), 201);
          if (subId && method === 'PATCH') return json(await updateMember(db, ctx, org, subId, body));
        }
        if (sub === 'accounts') {
          if (!subId && method === 'GET') { need(role, 'accounts.read'); return json(await listAccounts(db, org.id)); }
          if (!subId && method === 'POST') { need(role, 'accounts.write'); return json(await createAccount(db, ctx, org, body), 201); }
          if (subId && method === 'PATCH') { need(role, 'accounts.write'); return json(await updateAccount(db, ctx, org, subId, body)); }
        }
        if (sub === 'audit' && !subId && method === 'GET') { need(role, 'audit.read'); return json(await listAudit(db, org.id, url)); }
      }

      // 客戶供應商對照表
      const pm = path.match(/^\/api\/orgs\/([^/]+)\/parties(?:\/(import\/plan|import\/commit|imports)(?:\/([^/]+)\/report)?|\/([^/]+))?$/);
      if (pm) {
        const [, orgId, special, importId, pid] = pm;
        const { org, role } = await orgAccess(db, ctx, orgId);
        if (special === 'import/plan' && method === 'POST' && !importId) { need(role, 'parties.write'); return json(await P.plan(db, org, body)); }
        if (special === 'import/commit' && method === 'POST' && !importId) { need(role, 'parties.write'); return json(await P.commit(db, ctx, org, body), 201); }
        if (special === 'imports' && method === 'GET') {
          need(role, 'parties.write');
          return json(importId ? await P.getReport(db, org, importId) : await P.listImports(db, org));
        }
        if (!special && !pid && method === 'GET') { need(role, 'parties.read'); return json(await P.list(db, org)); }
        if (!special && !pid && method === 'POST') { need(role, 'parties.write'); return json(await P.create(db, ctx, org, body), 201); }
        if (!special && pid && method === 'PATCH') { need(role, 'parties.write'); return json(await P.update(db, ctx, org, pid, body)); }
      }

      const pj = path.match(/^\/api\/orgs\/([^/]+)\/projects$/);
      if (pj && method === 'GET') {
        const { org, role } = await orgAccess(db, ctx, pj[1]);
        need(role, 'vouchers.read');
        return json(await V.projects(db, org));
      }

      const vm = path.match(/^\/api\/orgs\/([^/]+)\/vouchers(?:\/([^/]+)(?:\/(submit|reject|post|void|reverse))?)?$/);
      if (vm) {
        const [, orgId, vid, action] = vm;
        const { org, role } = await orgAccess(db, ctx, orgId);
        if (!vid && method === 'GET') { need(role, 'vouchers.read'); return json(await V.list(db, org, url)); }
        if (!vid && method === 'POST') { need(role, 'vouchers.write'); return json(await V.create(db, ctx, org, body), 201); }
        if (vid && !action && method === 'GET') { need(role, 'vouchers.read'); return json(await V.detail(db, org, vid)); }
        if (vid && !action && method === 'PATCH') { need(role, 'vouchers.write'); return json(await V.update(db, ctx, org, vid, body)); }
        if (vid && action && method === 'POST') {
          if (action === 'submit') { need(role, 'vouchers.write'); return json(await V.submit(db, ctx, org, vid)); }
          if (action === 'void') { need(role, 'vouchers.write'); return json(await V.voidDraft(db, ctx, org, vid, body)); }
          if (action === 'post') { need(role, 'vouchers.approve'); return json(await V.post(db, ctx, org, vid)); }
          if (action === 'reject') { need(role, 'vouchers.approve'); return json(await V.reject(db, ctx, org, vid, body)); }
          if (action === 'reverse') { need(role, 'vouchers.approve'); return json(await V.reverse(db, ctx, org, vid, body)); }
        }
      }

      const rm = path.match(/^\/api\/orgs\/([^/]+)\/reports\/(fiscal-years|trial-balance|ledger|journal|financial-statements)$/);
      if (rm && method === 'GET') {
        const { org, role } = await orgAccess(db, ctx, rm[1]);
        need(role, 'reports.read');
        if (rm[2] === 'fiscal-years') return json(await R.fiscalYears(db, org));
        if (rm[2] === 'trial-balance') return json(await R.trialBalance(db, org, url));
        if (rm[2] === 'ledger') return json(await R.ledger(db, org, url));
        if (rm[2] === 'journal') return json(await R.journal(db, org, url));
        if (rm[2] === 'financial-statements') return json(await financialStatements(db, org, url));
      }

      // 用 Excel 匯入會計科目（要放在下面的 imports/:id 前面）
      const cm = path.match(/^\/api\/orgs\/([^/]+)\/imports\/coa\/(plan|commit)$/);
      if (cm && method === 'POST') {
        const { org, role } = await orgAccess(db, ctx, cm[1]);
        need(role, 'imports.manage');
        if (cm[2] === 'plan') return json(await C.plan(db, org, body));
        return json(await C.commit(db, ctx, org, body), 201);
      }

      const im = path.match(/^\/api\/orgs\/([^/]+)\/imports(?:\/(plan)|\/([^/]+)(?:\/(lines|commit|rollback|report))?)?$/);
      if (im) {
        const [, orgId, isPlan, bid, action] = im;
        const { org, role } = await orgAccess(db, ctx, orgId);
        need(role, 'imports.manage');
        if (isPlan && method === 'POST') return json(await I.plan(db, org, body));
        if (!isPlan && !bid && method === 'GET') return json(await I.listBatches(db, org));
        if (!isPlan && !bid && method === 'POST') return json(await I.createBatch(db, ctx, org, body), 201);
        if (bid && action === 'lines' && method === 'POST') return json(await I.uploadLines(db, org, bid, body));
        if (bid && action === 'commit' && method === 'POST') return json(await I.commit(db, ctx, org, bid));
        if (bid && action === 'report' && method === 'GET') return json(await I.getReport(db, org, bid));
        if (bid && action === 'rollback' && method === 'POST') return json(await I.rollback(db, ctx, org, bid, body));
      }

      throw new HttpError(404, '找不到這個功能');
    } catch (err) {
      if (err instanceof HttpError || err instanceof AuthError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: '系統發生錯誤，請稍後再試' }, 500);
    }
  };
}
