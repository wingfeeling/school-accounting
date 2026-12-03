// 第二階段：傳票、送審、核准過帳、沖銷
// 設計原則（參考 ERPNext 的會計模組）：
//   1. 已過帳的傳票不能修改或刪除；要更正就產生一張借貸相反的沖銷傳票。
//   2. 借貸必須平衡才能送審與過帳。
//   3. 過帳時才寫入總分類帳（gl_entries），總分類帳只能新增。
//   4. 每個動作都寫入稽核紀錄。

import { HttpError, now, uuid, str, auditStmt } from './util.js';

export const TYPES = { receipt: '收入傳票', payment: '支出傳票', transfer: '轉帳傳票' };
const TYPE_CHAR = { receipt: '收', payment: '支', transfer: '轉' };
export const STATUS = { draft: '草稿', submitted: '待核准', posted: '已過帳', reversed: '已沖銷', void: '已作廢' };
const MAX_LINES = 200;
const MAX_AMOUNT = 999_999_999_999; // 一兆以下
const CASH_PREFIXES = ['1101', '1102']; // 現金、銀行存款（含其子科目）
// 應收、應付、預付、預收、代收付、保證金這類「往來科目」，依會計原則要記錄對象，之後才查得到欠誰、誰欠學校多少
const PARTY_PREFIXES = ['1104', '1105', '1106', '1109', '1202', '1501', '1503', '2102', '2103', '2104', '2105', '2106', '2107', '2202', '2301'];
export const needsParty = (code) => PARTY_PREFIXES.some((p) => code.startsWith(p));
// 系統自動編號的格式（115-收-00001）。手動指定的號碼不能用這個格式，否則可能和之後的自動編號撞號
const AUTO_NUMBER_RE = /^\d+-[收支轉]-\d+$/;
const PROJECT_RE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff\-_.\/]{0,29}$/;

// 民國學年度：會計年度起始月之後算當年，之前算前一年。起始月為 1 月時就是民國年。
export function fiscalYear(dateStr, startMonth) {
  const [y, m] = dateStr.split('-').map(Number);
  return (m >= startMonth ? y : y - 1) - 1911;
}

function date(v, field = 'voucher_date') {
  const s = str(v, field, { max: 10 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, '日期格式需為 YYYY-MM-DD');
  const d = new Date(s + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new HttpError(400, '日期不存在');
  if (s < '1990-01-01' || s > '2100-12-31') throw new HttpError(400, '日期超出範圍');
  return s;
}

function amount(v, label) {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new HttpError(400, `${label}的金額必須是 0 以上的整數（元）`);
  if (n > MAX_AMOUNT) throw new HttpError(400, `${label}的金額太大`);
  return n;
}

// 驗證分錄：每行只能填借或貸其中一邊，科目必須是本校啟用中的明細科目
async function parseLines(db, org, raw) {
  if (!Array.isArray(raw)) throw new HttpError(400, '分錄格式錯誤');
  if (raw.length > MAX_LINES) throw new HttpError(400, `一張傳票最多 ${MAX_LINES} 行`);
  const ids = [...new Set(raw.map((l) => l?.account_id).filter((x) => typeof x === 'string'))];
  const accs = {};
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const rows = (await db.prepare(
      `SELECT id, code, name, is_postable, is_active FROM accounts WHERE org_id = ? AND id IN (${chunk.map(() => '?').join(',')})`
    ).bind(org.id, ...chunk).all()).results;
    for (const r of rows) accs[r.id] = r;
  }
  const pids = [...new Set(raw.map((l) => l?.party_id).filter((x) => typeof x === 'string' && x))];
  const parties = {};
  for (let i = 0; i < pids.length; i += 90) {
    const chunk = pids.slice(i, i + 90);
    const rows = (await db.prepare(
      `SELECT id, code, short_name, is_active FROM parties WHERE org_id = ? AND id IN (${chunk.map(() => '?').join(',')})`
    ).bind(org.id, ...chunk).all()).results;
    for (const r of rows) parties[r.id] = r;
  }
  return raw.map((l, i) => {
    const label = `第 ${i + 1} 行`;
    if (!l || typeof l !== 'object') throw new HttpError(400, `${label}格式錯誤`);
    const acc = accs[l.account_id];
    if (!acc) throw new HttpError(400, `${label}：請選擇科目`);
    if (!acc.is_postable) throw new HttpError(400, `${label}：${acc.code} ${acc.name} 是統制科目，請改選它底下的明細科目`);
    if (!acc.is_active) throw new HttpError(400, `${label}：${acc.code} ${acc.name} 已停用`);
    const debit = amount(l.debit, label);
    const credit = amount(l.credit, label);
    if (debit && credit) throw new HttpError(400, `${label}：借方和貸方只能填一邊`);
    if (!debit && !credit) throw new HttpError(400, `${label}：請填借方或貸方金額`);
    let party = null;
    if (l.party_id) {
      party = parties[l.party_id];
      if (!party) throw new HttpError(400, `${label}：找不到這個客戶供應商，請從清單選擇`);
      if (!party.is_active) throw new HttpError(400, `${label}：客戶供應商 ${party.code} ${party.short_name} 已停用`);
    }
    const project = String(l.project_code ?? '').trim().replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)) || null;
    if (project && !PROJECT_RE.test(project)) throw new HttpError(400, `${label}：專案代號「${project}」只能用中英文、數字和 - _ . /，最多 30 個字`);
    return { account_id: acc.id, code: acc.code, debit, credit, memo: str(l.memo, `${label}摘要`, { max: 200, required: false }),
      party_id: party?.id || null, party_code: party?.code || null, project_code: project };
  });
}

function totals(lines) {
  return lines.reduce((t, l) => ({ debit: t.debit + l.debit, credit: t.credit + l.credit }), { debit: 0, credit: 0 });
}

function assertBalanced(lines) {
  if (lines.length < 2) throw new HttpError(400, '傳票至少要有一行借方、一行貸方');
  const t = totals(lines);
  if (!lines.some((l) => l.debit) || !lines.some((l) => l.credit)) throw new HttpError(400, '傳票至少要有一行借方、一行貸方');
  if (t.debit !== t.credit) throw new HttpError(400, `借貸不平衡：借方 ${t.debit.toLocaleString()} 元，貸方 ${t.credit.toLocaleString()} 元，相差 ${Math.abs(t.debit - t.credit).toLocaleString()} 元`);
  return t.debit;
}

// 提醒（不擋）：收入傳票通常借記現金／銀行；支出傳票通常貸記現金／銀行
function warnings(type, lines) {
  const isCash = (code) => CASH_PREFIXES.some((p) => code.startsWith(p));
  const w = [];
  if (type === 'receipt' && !lines.some((l) => l.debit && isCash(l.code))) w.push('收入傳票通常會借記「現金」或「銀行存款」，請確認傳票種類是否正確');
  if (type === 'payment' && !lines.some((l) => l.credit && isCash(l.code))) w.push('支出傳票通常會貸記「現金」或「銀行存款」，請確認傳票種類是否正確');
  if (type === 'transfer' && lines.some((l) => isCash(l.code))) w.push('轉帳傳票通常不涉及現金或銀行存款，若有收付款建議改用收入或支出傳票');
  const noParty = lines.map((l, i) => [l, i]).filter(([l]) => needsParty(l.code) && !l.party_id);
  if (noParty.length) w.push(`第 ${noParty.map(([, i]) => i + 1).join('、')} 行是應收、應付或預收付這類往來科目，建議填上客戶供應商，之後才查得到是哪一家的款項`);
  return w;
}

function lineStmts(db, voucherId, orgId, lines) {
  return lines.map((l, i) => db.prepare(
    'INSERT INTO voucher_lines (id, voucher_id, org_id, line_no, account_id, debit, credit, memo, party_id, project_code) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).bind(uuid(), voucherId, orgId, i + 1, l.account_id, l.debit, l.credit, l.memo, l.party_id ?? null, l.project_code ?? null));
}

const snapshot = (v, lines) => ({
  number: v.number, voucher_type: v.voucher_type, voucher_date: v.voucher_date, description: v.description,
  counterparty: v.counterparty, total: v.total, status: v.status, attachments: v.attachments ?? 0,
  lines: lines?.map((l) => ({ code: l.code, debit: l.debit, credit: l.credit, memo: l.memo, party: l.party_code || undefined, project: l.project_code || undefined })),
});

async function getVoucher(db, org, id) {
  const v = await db.prepare('SELECT * FROM vouchers WHERE id = ? AND org_id = ?').bind(id, org.id).first();
  if (!v) throw new HttpError(404, '找不到這張傳票');
  return v;
}

async function getLines(db, voucherId) {
  return (await db.prepare(
    `SELECT l.id, l.line_no, l.account_id, a.code, a.name AS account_name, l.debit, l.credit, l.memo,
            l.party_id, p.code AS party_code, p.short_name AS party_name, l.project_code
     FROM voucher_lines l JOIN accounts a ON a.id = l.account_id LEFT JOIN parties p ON p.id = l.party_id
     WHERE l.voucher_id = ? ORDER BY l.line_no`
  ).bind(voucherId).all()).results;
}

function header(body, org, base = {}) {
  const out = { ...base };
  if (body.voucher_type !== undefined || !base.voucher_type) {
    if (!TYPES[body.voucher_type]) throw new HttpError(400, '請選擇傳票種類（收入、支出、轉帳）');
    out.voucher_type = body.voucher_type;
  }
  if (body.voucher_date !== undefined || !base.voucher_date) out.voucher_date = date(body.voucher_date);
  if (body.description !== undefined || !base.description) out.description = str(body.description, '摘要', { max: 300 });
  if (body.counterparty !== undefined) out.counterparty = str(body.counterparty, '收付款對象', { max: 100, required: false });
  if (body.number !== undefined) {
    const n = String(body.number ?? '').trim().replace(/[Ａ-Ｚａ-ｚ０-９－]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
    if (n && (n.length > 30 || /\s/.test(n))) throw new HttpError(400, '傳票號碼最多 30 個字，不能有空白');
    if (n && AUTO_NUMBER_RE.test(n)) throw new HttpError(400, `「${n}」是系統自動編號的格式（例如 115-收-00001），手動指定的號碼請改用其他格式，或留空讓系統在核准時自動編號`);
    out.number = n || null;
  }
  if (body.attachments !== undefined) {
    const a = body.attachments === '' || body.attachments === null ? 0 : Number(body.attachments);
    if (!Number.isInteger(a) || a < 0 || a > 999) throw new HttpError(400, '附件張數必須是 0～999 的整數');
    out.attachments = a;
  }
  out.fiscal_year = fiscalYear(out.voucher_date, org.fiscal_year_start_month);
  return out;
}

// ---------- 查詢 ----------

export async function list(db, org, url) {
  const p = url.searchParams;
  const where = ['v.org_id = ?']; const args = [org.id];
  const status = p.get('status');
  if (status) {
    const list = status.split(',').filter((s) => STATUS[s]);
    if (list.length) { where.push(`v.status IN (${list.map(() => '?').join(',')})`); args.push(...list); }
  }
  if (p.get('type') && TYPES[p.get('type')]) { where.push('v.voucher_type = ?'); args.push(p.get('type')); }
  if (p.get('from')) { where.push('v.voucher_date >= ?'); args.push(date(p.get('from'), 'from')); }
  if (p.get('to')) { where.push('v.voucher_date <= ?'); args.push(date(p.get('to'), 'to')); }
  const q = (p.get('q') || '').trim().slice(0, 50);
  if (q) {
    where.push(`(v.number LIKE ? ESCAPE '\\' OR v.description LIKE ? ESCAPE '\\' OR v.counterparty LIKE ? ESCAPE '\\')`);
    const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    args.push(like, like, like);
  }
  const limit = Math.min(Math.max(Number(p.get('limit')) || 200, 1), 500);
  return (await db.prepare(
    `SELECT v.id, v.number, v.voucher_type, v.voucher_date, v.fiscal_year, v.description, v.counterparty, v.status, v.total,
            v.reversal_of_id, v.reversed_by_id, v.created_at, v.posted_at, v.import_batch_id,
            cu.email AS created_by_email, pu.email AS posted_by_email
     FROM vouchers v JOIN users cu ON cu.id = v.created_by LEFT JOIN users pu ON pu.id = v.posted_by
     WHERE ${where.join(' AND ')}
     ORDER BY CASE v.status WHEN 'submitted' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, v.voucher_date DESC, v.created_at DESC
     LIMIT ?`
  ).bind(...args, limit).all()).results;
}

export async function detail(db, org, id) {
  const v = await db.prepare(
    `SELECT v.*, cu.email AS created_by_email, su.email AS submitted_by_email, pu.email AS posted_by_email,
            ro.number AS reversal_of_number, rb.number AS reversed_by_number,
            ib.source_name AS import_source, ib.committed_at AS imported_at
     FROM vouchers v JOIN users cu ON cu.id = v.created_by
     LEFT JOIN import_batches ib ON ib.id = v.import_batch_id
     LEFT JOIN users su ON su.id = v.submitted_by LEFT JOIN users pu ON pu.id = v.posted_by
     LEFT JOIN vouchers ro ON ro.id = v.reversal_of_id LEFT JOIN vouchers rb ON rb.id = v.reversed_by_id
     WHERE v.id = ? AND v.org_id = ?`
  ).bind(id, org.id).first();
  if (!v) throw new HttpError(404, '找不到這張傳票');
  const lines = await getLines(db, id);
  const history = (await db.prepare(
    `SELECT action, actor_email, after_json, created_at FROM audit_log WHERE org_id = ? AND entity = 'voucher' AND entity_id = ? ORDER BY id`
  ).bind(org.id, id).all()).results.map((r) => {
    const a = r.after_json ? JSON.parse(r.after_json) : {};
    return { action: r.action, actor_email: r.actor_email, created_at: r.created_at, reason: a.reason || null };
  });
  return { ...v, lines, history, warnings: warnings(v.voucher_type, lines) };
}

// ---------- 草稿 ----------

// 手動指定的傳票號碼不能和其他傳票（包括草稿、已作廢的）重複
async function assertNumberFree(db, org, number, selfId) {
  if (!number) return;
  const other = await db.prepare('SELECT status, voucher_date FROM vouchers WHERE org_id = ? AND number = ? AND id <> ?').bind(org.id, number, selfId).first();
  if (other) throw new HttpError(409, `傳票號碼 ${number} 已經被另一張傳票使用了（${STATUS[other.status]}，${other.voucher_date}），請換一個號碼或留空自動編號`);
}
async function numberGuard(fn, number) {
  try { return await fn(); } catch (err) {
    if (number && /UNIQUE/i.test(String(err.message))) throw new HttpError(409, `傳票號碼 ${number} 已經被另一張傳票使用了，請換一個號碼或留空自動編號`);
    throw err;
  }
}

// 專案代號清單（輸入傳票時的提示）：曾經用過的代號
export async function projects(db, org) {
  return (await db.prepare(
    `SELECT project_code AS code, COUNT(*) AS n, MAX(v.voucher_date) AS last_date FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
     WHERE l.org_id = ? AND project_code IS NOT NULL AND v.status <> 'void' GROUP BY project_code ORDER BY project_code`
  ).bind(org.id).all()).results;
}

export async function create(db, ctx, org, body) {
  const h = header(body, org);
  const lines = await parseLines(db, org, body.lines ?? []);
  const id = uuid();
  const total = totals(lines).debit;
  const v = { id, ...h, counterparty: h.counterparty ?? null, total, status: 'draft', number: h.number ?? null, attachments: h.attachments ?? 0 };
  await assertNumberFree(db, org, v.number, id);
  await numberGuard(() => db.batch([
    db.prepare(
      `INSERT INTO vouchers (id, org_id, voucher_type, voucher_date, fiscal_year, description, counterparty, total, created_by, number, attachments)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(id, org.id, v.voucher_type, v.voucher_date, v.fiscal_year, v.description, v.counterparty, total, ctx.user.id, v.number, v.attachments),
    ...lineStmts(db, id, org.id, lines),
    auditStmt(db, ctx, { org_id: org.id, action: 'create', entity: 'voucher', entity_id: id, after: snapshot(v, lines) }),
  ]), v.number);
  return detail(db, org, id);
}

export async function update(db, ctx, org, id, body) {
  const before = await getVoucher(db, org, id);
  if (before.status !== 'draft') throw new HttpError(409, `${STATUS[before.status]}的傳票不能修改${before.status === 'submitted' ? '，請主管先退回' : ''}`);
  const beforeLines = await getLines(db, id);
  const h = header(body, org, before);
  const lines = body.lines !== undefined ? await parseLines(db, org, body.lines) : beforeLines;
  const total = totals(lines).debit;
  const after = { ...before, ...h, total };
  await assertNumberFree(db, org, after.number, id);
  const stmts = [
    db.prepare(
      `UPDATE vouchers SET voucher_type=?, voucher_date=?, fiscal_year=?, description=?, counterparty=?, total=?, number=?, attachments=?, updated_at=?
       WHERE id=? AND status='draft'`
    ).bind(after.voucher_type, after.voucher_date, after.fiscal_year, after.description, after.counterparty ?? null, total, after.number ?? null, after.attachments ?? 0, now(), id),
  ];
  if (body.lines !== undefined) {
    stmts.push(db.prepare('DELETE FROM voucher_lines WHERE voucher_id = ?').bind(id), ...lineStmts(db, id, org.id, lines));
  }
  stmts.push(auditStmt(db, ctx, { org_id: org.id, action: 'update', entity: 'voucher', entity_id: id,
    before: snapshot(before, beforeLines), after: snapshot(after, lines) }));
  await numberGuard(() => db.batch(stmts), after.number);
  return detail(db, org, id);
}

// ---------- 流程 ----------

async function transition(db, ctx, org, v, { from, to, set = {}, action, reason }) {
  const cols = Object.keys(set);
  const res = await db.batch([
    db.prepare(`UPDATE vouchers SET status=?, updated_at=?${cols.map((c) => `, ${c}=?`).join('')} WHERE id=? AND status=?`)
      .bind(to, now(), ...cols.map((c) => set[c]), v.id, from),
    auditStmt(db, ctx, { org_id: org.id, action, entity: 'voucher', entity_id: v.id,
      before: { status: v.status }, after: { status: to, number: v.number, reason: reason || undefined } }),
  ]);
  if (!res[0].meta.changes) throw new HttpError(409, '傳票狀態已被其他人變更，請重新整理');
}

export async function submit(db, ctx, org, id) {
  const v = await getVoucher(db, org, id);
  if (v.status !== 'draft') throw new HttpError(409, '只有草稿可以送審');
  const lines = await getLines(db, id);
  // 送審前重新檢查科目狀態（科目可能在草稿期間被停用）
  await parseLines(db, org, lines);
  assertBalanced(lines);
  await transition(db, ctx, org, v, { from: 'draft', to: 'submitted', action: 'submit',
    set: { submitted_by: ctx.user.id, submitted_at: now(), reject_reason: null } });
  return detail(db, org, id);
}

export async function reject(db, ctx, org, id, body) {
  const v = await getVoucher(db, org, id);
  if (v.status !== 'submitted') throw new HttpError(409, '只有待核准的傳票可以退回');
  const reason = str(body.reason, '退回原因', { max: 300 });
  await transition(db, ctx, org, v, { from: 'submitted', to: 'draft', action: 'reject', reason, set: { reject_reason: reason } });
  return detail(db, org, id);
}

export async function voidDraft(db, ctx, org, id, body) {
  const v = await getVoucher(db, org, id);
  if (v.status !== 'draft') throw new HttpError(409, v.status === 'posted' ? '已過帳的傳票不能作廢，請用沖銷' : '只有草稿可以作廢');
  const reason = str(body.reason, '作廢原因', { max: 300 });
  await transition(db, ctx, org, v, { from: 'draft', to: 'void', action: 'void', reason });
  return detail(db, org, id);
}

// 編號、改狀態、寫總分類帳：同一個交易內完成，任何一步失敗就全部不算
function postStmts(db, ctx, org, v, at) {
  const ch = TYPE_CHAR[v.voucher_type];
  return [
    // 有手動指定號碼的傳票不佔用自動編號
    db.prepare(
      `INSERT INTO voucher_sequences (org_id, fiscal_year, voucher_type, last_no)
       SELECT ?1, ?2, ?3, 1 WHERE (SELECT number FROM vouchers WHERE id = ?4) IS NULL
       ON CONFLICT (org_id, fiscal_year, voucher_type) DO UPDATE SET last_no = last_no + 1`
    ).bind(org.id, v.fiscal_year, v.voucher_type, v.id),
    db.prepare(
      `UPDATE vouchers SET status='posted', posted_by=?, posted_at=?, updated_at=?,
         number = COALESCE(number, ? || '-' || ? || '-' || printf('%05d', (SELECT last_no FROM voucher_sequences WHERE org_id=? AND fiscal_year=? AND voucher_type=?)))
       WHERE id=? AND status='submitted'`
    ).bind(ctx.user.id, at, at, String(v.fiscal_year), ch, org.id, v.fiscal_year, v.voucher_type, v.id),
    db.prepare(
      `INSERT INTO gl_entries (org_id, voucher_id, voucher_line_id, account_id, entry_date, fiscal_year, debit, credit)
       SELECT ?, l.voucher_id, l.id, l.account_id, ?, ?, l.debit, l.credit FROM voucher_lines l WHERE l.voucher_id = ? ORDER BY l.line_no`
    ).bind(org.id, v.voucher_date, v.fiscal_year, v.id),
  ];
}

function assertSeparation(ctx, org, v) {
  if (org.require_separate_approver && (v.created_by === ctx.user.id || v.submitted_by === ctx.user.id)) {
    throw new HttpError(403, '依內部控制規定，製票或送審的人不能核准自己的傳票');
  }
}

export async function post(db, ctx, org, id) {
  const v = await getVoucher(db, org, id);
  if (v.status !== 'submitted') throw new HttpError(409, '只有待核准的傳票可以過帳');
  assertSeparation(ctx, org, v);
  const lines = await getLines(db, id);
  await parseLines(db, org, lines);
  const total = assertBalanced(lines);
  if (total !== v.total) throw new HttpError(409, '傳票合計與分錄不符，請退回重新確認');
  const at = now();
  let res;
  try {
    res = await db.batch([
      ...postStmts(db, ctx, org, v, at),
      auditStmt(db, ctx, { org_id: org.id, action: 'post', entity: 'voucher', entity_id: id, before: { status: 'submitted' }, after: { status: 'posted' } }),
    ]);
  } catch (err) {
    if (/UNIQUE|posted voucher|balanced/i.test(String(err.message))) throw new HttpError(409, '傳票狀態已被其他人變更，請重新整理');
    throw err;
  }
  if (!res[1].meta.changes) throw new HttpError(409, '傳票狀態已被其他人變更，請重新整理');
  return detail(db, org, id);
}

// 沖銷：產生一張借貸對調的新傳票並立即過帳，原傳票標記為「已沖銷」
export async function reverse(db, ctx, org, id, body) {
  const orig = await getVoucher(db, org, id);
  if (orig.status === 'reversed') throw new HttpError(409, '這張傳票已經沖銷過了');
  if (orig.status !== 'posted') throw new HttpError(409, '只有已過帳的傳票可以沖銷；草稿請直接修改或作廢');
  if (orig.reversal_of_id) throw new HttpError(409, '沖銷傳票不能再沖銷；如需更正請另開新傳票');
  const reason = str(body.reason, '沖銷原因', { max: 300 });
  const vdate = body.voucher_date ? date(body.voucher_date) : now().slice(0, 10);
  if (vdate < orig.voucher_date) throw new HttpError(400, '沖銷日期不能早於原傳票日期');
  const lines = (await getLines(db, id)).map((l) => ({ ...l, debit: l.credit, credit: l.debit, memo: l.memo }));

  const rid = uuid();
  const at = now();
  const rv = {
    id: rid, voucher_type: orig.voucher_type, voucher_date: vdate,
    fiscal_year: fiscalYear(vdate, org.fiscal_year_start_month),
    description: `沖銷 ${orig.number}：${reason}`.slice(0, 300), counterparty: orig.counterparty, total: orig.total,
  };
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO vouchers (id, org_id, voucher_type, voucher_date, fiscal_year, description, counterparty, total, reversal_of_id, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).bind(rid, org.id, rv.voucher_type, vdate, rv.fiscal_year, rv.description, rv.counterparty, rv.total, orig.id, ctx.user.id),
      ...lineStmts(db, rid, org.id, lines),
      db.prepare(`UPDATE vouchers SET status='submitted', submitted_by=?, submitted_at=? WHERE id=?`).bind(ctx.user.id, at, rid),
      ...postStmts(db, ctx, org, rv, at),
      db.prepare(`UPDATE vouchers SET status='reversed', reversed_by_id=?, updated_at=? WHERE id=? AND status='posted' AND reversed_by_id IS NULL`)
        .bind(rid, at, orig.id),
      // 若原傳票已被別人同時沖銷，上一行不會更新任何資料；這一行會讓整批交易失敗
      db.prepare(`INSERT INTO gl_entries (org_id, voucher_id, voucher_line_id, account_id, entry_date, fiscal_year, debit, credit)
                  SELECT org_id, voucher_id, voucher_line_id, account_id, entry_date, fiscal_year, debit, credit FROM gl_entries
                  WHERE voucher_id = ? AND NOT EXISTS (SELECT 1 FROM vouchers WHERE id = ? AND reversed_by_id = ?) LIMIT 1`)
        .bind(rid, orig.id, rid),
      auditStmt(db, ctx, { org_id: org.id, action: 'create', entity: 'voucher', entity_id: rid,
        after: { ...snapshot({ ...rv, status: 'draft' }, lines), reason: `沖銷 ${orig.number}` } }),
      auditStmt(db, ctx, { org_id: org.id, action: 'post', entity: 'voucher', entity_id: rid, after: { status: 'posted' } }),
      auditStmt(db, ctx, { org_id: org.id, action: 'reverse', entity: 'voucher', entity_id: orig.id,
        before: { status: 'posted', number: orig.number }, after: { status: 'reversed', number: orig.number, reason, reversed_by: rid } }),
    ]);
  } catch (err) {
    if (/UNIQUE|immutable|status/i.test(String(err.message))) throw new HttpError(409, '這張傳票已被其他人沖銷，請重新整理');
    throw err;
  }
  return { original: await detail(db, org, id), reversal: await detail(db, org, rid) };
}

// 科目是否已經有分錄（有的話就不能改成統制科目，也不能在下面加子科目）
export async function accountUsage(db, accountId) {
  const used = await db.prepare('SELECT 1 FROM voucher_lines WHERE account_id = ? LIMIT 1').bind(accountId).first();
  const bal = await db.prepare('SELECT COALESCE(SUM(debit),0) - COALESCE(SUM(credit),0) AS b FROM gl_entries WHERE account_id = ?').bind(accountId).first();
  return { used: !!used, balance: bal.b };
}
