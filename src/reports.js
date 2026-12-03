// 第三階段：報表（日記帳、總分類帳、試算表）
// 全部從總分類帳 gl_entries 計算，只包含已過帳的傳票（沖銷傳票也會算進去，跟原傳票互相抵銷）。
//
// 期初餘額的算法：
//   資產、負債、淨值：從開帳以來累計到期初前一天
//   收益、費用：只累計「同一學年度」內期初前的金額（每學年度重新起算）
//   以前學年度的收支差額，因為還沒做年度結帳，會以「累計餘絀（尚未結轉）」一列顯示在淨值，讓試算表平衡。

import { HttpError } from './util.js';
import { fiscalYear } from './vouchers.js';

const BS = new Set(['asset', 'liability', 'equity']);
const MAX_JOURNAL_LINES = 5000;
const MAX_LEDGER_LINES = 5000;

function dateParam(url, name) {
  const s = url.searchParams.get(name);
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, '請選擇日期區間');
  const d = new Date(s + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new HttpError(400, '日期不存在');
  return s;
}

// 學年度的起訖日期（民國學年度 → 西元日期）
export function fiscalRange(fy, startMonth) {
  const y = fy + 1911;
  const pad = (n) => String(n).padStart(2, '0');
  const from = `${y}-${pad(startMonth)}-01`;
  const endY = startMonth === 1 ? y : y + 1;
  const endM = startMonth === 1 ? 12 : startMonth - 1;
  const last = new Date(Date.UTC(endY, endM, 0)).getUTCDate();
  return { from, to: `${endY}-${pad(endM)}-${pad(last)}` };
}

function range(url, org, { sameYear }) {
  const from = dateParam(url, 'from');
  const to = dateParam(url, 'to');
  if (from > to) throw new HttpError(400, '開始日期不能晚於結束日期');
  const fy = fiscalYear(from, org.fiscal_year_start_month);
  if (sameYear && fiscalYear(to, org.fiscal_year_start_month) !== fy) {
    throw new HttpError(400, `日期區間要在同一個學年度內（${fy} 學年度：${fiscalRange(fy, org.fiscal_year_start_month).from} 至 ${fiscalRange(fy, org.fiscal_year_start_month).to}）`);
  }
  return { from, to, fy };
}

// 有資料的學年度清單（含目前學年度），給畫面的下拉選單用
export async function fiscalYears(db, org) {
  const rows = (await db.prepare('SELECT DISTINCT fiscal_year FROM gl_entries WHERE org_id = ?').bind(org.id).all()).results;
  const today = new Date().toISOString().slice(0, 10);
  const current = fiscalYear(today, org.fiscal_year_start_month);
  const set = new Set([current, ...rows.map((r) => r.fiscal_year)]);
  return {
    current, today,
    years: [...set].sort((a, b) => b - a).map((fy) => ({ fiscal_year: fy, ...fiscalRange(fy, org.fiscal_year_start_month) })),
  };
}

// ---------- 試算表 ----------

export async function trialBalance(db, org, url) {
  const { from, to, fy } = range(url, org, { sameYear: true });
  const accounts = (await db.prepare(
    'SELECT id, code, name, category, normal_balance, parent_id, level, is_postable, is_active FROM accounts WHERE org_id = ? ORDER BY code'
  ).bind(org.id).all()).results;
  const sums = (await db.prepare(
    `SELECT account_id,
       SUM(CASE WHEN entry_date < ?1 THEN debit - credit ELSE 0 END) AS before_all,
       SUM(CASE WHEN entry_date < ?1 AND fiscal_year = ?3 THEN debit - credit ELSE 0 END) AS before_fy,
       SUM(CASE WHEN entry_date < ?1 AND fiscal_year < ?3 THEN debit - credit ELSE 0 END) AS prior_years,
       SUM(CASE WHEN entry_date >= ?1 THEN debit ELSE 0 END) AS debit,
       SUM(CASE WHEN entry_date >= ?1 THEN credit ELSE 0 END) AS credit
     FROM gl_entries WHERE org_id = ?4 AND entry_date <= ?2 GROUP BY account_id`
  ).bind(from, to, fy, org.id).all()).results;
  const byId = Object.fromEntries(sums.map((r) => [r.account_id, r]));

  const rows = new Map();
  let priorSurplus = 0; // 以前學年度收支差額（借減貸）
  for (const a of accounts) {
    const s = byId[a.id] || { before_all: 0, before_fy: 0, prior_years: 0, debit: 0, credit: 0 };
    const opening = BS.has(a.category) ? s.before_all : s.before_fy;
    if (!BS.has(a.category)) priorSurplus += s.prior_years;
    rows.set(a.id, { ...a, opening, debit: s.debit, credit: s.credit });
  }
  // 統制科目 = 底下所有明細科目的合計
  for (const a of [...accounts].sort((x, y) => y.level - x.level)) {
    const r = rows.get(a.id);
    if (!a.parent_id || !rows.has(a.parent_id)) continue;
    const p = rows.get(a.parent_id);
    p.opening += r.opening; p.debit += r.debit; p.credit += r.credit;
  }
  const list = [...rows.values()].map((r) => ({ ...r, closing: r.opening + r.debit - r.credit }));
  if (priorSurplus) {
    list.push({ id: null, code: '—', name: '累計餘絀（以前學年度，尚未結轉）', category: 'equity', normal_balance: 'credit',
      level: 2, is_postable: 1, is_virtual: 1, opening: priorSurplus, debit: 0, credit: 0, closing: priorSurplus });
  }
  // 合計只加明細科目，統制科目是小計，不重複計算
  const leaf = list.filter((r) => r.is_postable);
  const tot = { opening_debit: 0, opening_credit: 0, debit: 0, credit: 0, closing_debit: 0, closing_credit: 0 };
  for (const r of leaf) {
    if (r.opening > 0) tot.opening_debit += r.opening; else tot.opening_credit -= r.opening;
    tot.debit += r.debit; tot.credit += r.credit;
    if (r.closing > 0) tot.closing_debit += r.closing; else tot.closing_credit -= r.closing;
  }
  const balanced = tot.opening_debit === tot.opening_credit && tot.debit === tot.credit && tot.closing_debit === tot.closing_credit;
  return { from, to, fiscal_year: fy, rows: list, totals: tot, balanced };
}

// ---------- 總分類帳（單一科目的明細） ----------

export async function ledger(db, org, url) {
  const { from, to, fy } = range(url, org, { sameYear: true });
  const acc = await db.prepare('SELECT id, code, name, category, normal_balance, is_postable FROM accounts WHERE id = ? AND org_id = ?')
    .bind(url.searchParams.get('account_id') || '', org.id).first();
  if (!acc) throw new HttpError(400, '請選擇科目');
  // 統制科目會包含底下所有子科目（子科目代碼都以上層代碼開頭）
  const scope = `account_id IN (SELECT id FROM accounts WHERE org_id = ?1 AND (id = ?2 OR code LIKE ?3))`;
  const like = acc.code + '%';
  const yearCond = BS.has(acc.category) ? '' : 'AND fiscal_year = ?5';
  const open = await db.prepare(
    `SELECT COALESCE(SUM(debit - credit), 0) AS b FROM gl_entries WHERE org_id = ?1 AND ${scope} AND entry_date < ?4 ${yearCond}`
  ).bind(...[org.id, acc.id, like, from, ...(yearCond ? [fy] : [])]).first();
  const entries = (await db.prepare(
    `SELECT g.entry_date, g.debit, g.credit, v.id AS voucher_id, v.number, v.description, v.status, l.memo, a.code, a.name AS account_name,
            l.project_code, p.code AS party_code, p.short_name AS party_name
     FROM gl_entries g JOIN vouchers v ON v.id = g.voucher_id JOIN voucher_lines l ON l.id = g.voucher_line_id JOIN accounts a ON a.id = g.account_id
     LEFT JOIN parties p ON p.id = l.party_id
     WHERE g.org_id = ?1 AND g.${scope} AND g.entry_date BETWEEN ?4 AND ?5
     ORDER BY g.entry_date, g.id LIMIT ${MAX_LEDGER_LINES + 1}`
  ).bind(org.id, acc.id, like, from, to).all()).results;
  if (entries.length > MAX_LEDGER_LINES) throw new HttpError(400, `筆數超過 ${MAX_LEDGER_LINES} 筆，請縮短日期區間`);
  let bal = open.b; let debit = 0; let credit = 0;
  for (const e of entries) { bal += e.debit - e.credit; e.balance = bal; debit += e.debit; credit += e.credit; }
  return { from, to, fiscal_year: fy, account: acc, opening: open.b, entries, debit, credit, closing: bal };
}

// ---------- 日記帳（依日期列出每張已過帳傳票與分錄） ----------

export async function journal(db, org, url) {
  const { from, to } = range(url, org, { sameYear: false });
  const rows = (await db.prepare(
    `SELECT v.id, v.number, v.voucher_type, v.voucher_date, v.description, v.counterparty, v.status, v.reversal_of_id,
            l.line_no, a.code, a.name AS account_name, l.debit, l.credit, l.memo, l.project_code, p.short_name AS party_name
     FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id JOIN accounts a ON a.id = l.account_id LEFT JOIN parties p ON p.id = l.party_id
     WHERE v.org_id = ? AND v.status IN ('posted','reversed') AND v.voucher_date BETWEEN ? AND ?
     ORDER BY v.voucher_date, v.posted_at, v.number, l.line_no LIMIT ${MAX_JOURNAL_LINES + 1}`
  ).bind(org.id, from, to).all()).results;
  if (rows.length > MAX_JOURNAL_LINES) throw new HttpError(400, `筆數超過 ${MAX_JOURNAL_LINES} 筆，請縮短日期區間`);
  const vouchers = []; const idx = {};
  let debit = 0; let credit = 0;
  for (const r of rows) {
    if (!idx[r.id]) {
      idx[r.id] = { id: r.id, number: r.number, voucher_type: r.voucher_type, voucher_date: r.voucher_date, description: r.description,
        counterparty: r.counterparty, status: r.status, reversal_of_id: r.reversal_of_id, lines: [] };
      vouchers.push(idx[r.id]);
    }
    idx[r.id].lines.push({ code: r.code, account_name: r.account_name, debit: r.debit, credit: r.credit, memo: r.memo, party_name: r.party_name, project_code: r.project_code });
    debit += r.debit; credit += r.credit;
  }
  return { from, to, vouchers, debit, credit };
}
