// 從原會計系統匯入總分類帳
//
// 流程（Excel 在瀏覽器裡解析，後端只收整理好的資料）：
//   1. plan    ：送科目清單過來，回傳每個科目會「新增」還是「沿用」、放在哪個上層科目底下、有沒有問題
//   2. create  ：建立一個匯入批次（科目、期初餘額、選項）
//   3. lines   ：分段上傳分錄到暫存區（大檔案分好幾次傳，每次最多 MAX_CHUNK 行）
//   4. commit  ：一次寫入（一個資料庫交易，全部成功或全部不算）：
//                建立科目 → 期初開帳傳票 → 每張傳票 → 過帳 → 總分類帳
//   5. rollback：整批復原（只限最近一次匯入，且其中的傳票都沒有被沖銷）
//
// 期初餘額：以「原系統的上期結餘 − 新系統在那一天已經有的餘額」產生一張開帳傳票，
// 所以先匯入 114 學年度、再匯入 115 學年度時，不會重複開帳。
// 原系統傳票號碼已經存在的傳票會略過（重複匯入同一段期間不會重複入帳）。

import { HttpError, now, uuid, str, auditStmt } from './util.js';
import { fiscalYear } from './vouchers.js';
import { buildTemplate } from './coa-private-school.js';

const TEMPLATE = new Map(buildTemplate().map((a) => [a.code, a]));

export const MAX_CHUNK = 2000;
const MAX_LINES = 200_000;
const MAX_ACCOUNTS = 3000;
const MAX_AMOUNT = 999_999_999_999;
const TYPES = new Set(['receipt', 'payment', 'transfer']);
const BS = new Set(['asset', 'liability', 'equity']);

function isoDate(v, field) {
  const s = str(v, field, { max: 10 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, `${field} 日期格式錯誤`);
  const d = new Date(s + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s || s < '1990-01-01' || s > '2100-12-31') throw new HttpError(400, `${field} 日期不正確`);
  return s;
}
const int = (v, label) => {
  if (!Number.isInteger(v) || Math.abs(v) > MAX_AMOUNT) throw new HttpError(400, `${label} 金額必須是整數（元）`);
  return v;
};
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const roc = (iso) => { const [y, m, d] = iso.split('-'); return `${Number(y) - 1911}/${m}/${d}`; };

function parseAccounts(raw) {
  if (!Array.isArray(raw) || !raw.length) throw new HttpError(400, '檔案裡沒有科目');
  if (raw.length > MAX_ACCOUNTS) throw new HttpError(400, `科目超過 ${MAX_ACCOUNTS} 個`);
  const seen = new Set();
  return raw.map((a, i) => {
    const code = str(a?.code, `第 ${i + 1} 個科目代碼`, { max: 20 });
    if (!/^\d+$/.test(code)) throw new HttpError(400, `科目代碼 ${code} 只能是數字`);
    if (seen.has(code)) throw new HttpError(400, `科目代碼 ${code} 重複`);
    seen.add(code);
    return { code, name: (str(a?.name, `科目 ${code} 名稱`, { max: 100, required: false }) || `科目 ${code}`), has_lines: !!a?.has_lines, summary: !!a?.summary };
  });
}

// ---------- 1. 科目對照 ----------
// 規則：
//   代碼已存在 → 沿用（可選擇改成原系統的名稱）
//   代碼不存在 → 新增，放在「代碼開頭相同、而且最長」的科目底下（例如 1102101 放在 1102 銀行存款底下）
//   上層原本是明細科目 → 改成統制科目；但如果上層已經有傳票使用，就不能這樣做
//
// 有問題的科目不會擋下整批匯入：
//   error      ：這個科目建立不了（例如找不到上層），只略過這個科目（和它底下的子科目）
//   post_error ：科目在，但不能直接記帳（例如是統制科目、已停用），用到它的傳票會略過
//
// 新系統完全找不到上層科目時（例如建學校時沒有套用預設科目表），依「私立學校預設科目表」自動補建需要的上層科目
//   （例如 1102101 → 補建 1 資產、11 流動資產、1102 銀行存款），再把原系統的科目放在底下
export async function planAccounts(db, org, fileAccounts, { renameToFile = true } = {}) {
  const existing = (await db.prepare(
    'SELECT id, code, name, category, normal_balance, parent_id, level, is_postable, is_active FROM accounts WHERE org_id = ?'
  ).bind(org.id).all()).results;
  const byCode = new Map(existing.map((a) => [a.code, { ...a, existing: true }]));
  const used = new Set((await db.prepare('SELECT DISTINCT account_id FROM voucher_lines WHERE org_id = ?').bind(org.id).all()).results.map((r) => r.account_id));

  const sorted = [...fileAccounts].sort((a, b) => a.code.length - b.code.length || (a.code < b.code ? -1 : 1));
  const fileCodes = new Set(sorted.map((a) => a.code));
  const items = new Map();
  const toControl = new Map(); // 會被改成統制科目的既有科目
  const failed = new Map(); // 建立不了的科目代碼 → 名稱
  const autoParents = []; // 依預設科目表自動補建的上層科目
  // 依預設科目表補建 code 的上層科目鏈，回傳最近的上層（補不了就回傳 null）。
  // 只有在新系統原本完全找不到上層時才會呼叫，所以鏈上的科目不是這次剛補建的、就是這次要新增的（都是啟用中）
  const addTemplateParents = (code) => {
    const chain = [];
    for (let len = 1; len < code.length; len++) {
      const t = TEMPLATE.get(code.slice(0, len));
      if (t) chain.push(t);
    }
    let parent = null;
    for (const t of chain) {
      const ex = byCode.get(t.code);
      if (ex) { parent = ex; continue; }
      const acc = {
        id: uuid(), code: t.code, name: t.name, category: t.category, normal_balance: t.normal_balance,
        parent_id: parent ? parent.id : null, level: parent ? parent.level + 1 : 1, is_postable: t.is_postable, is_active: 1, existing: false,
        auto: true, description: '匯入時依私立學校預設科目表自動補建的上層科目',
      };
      if (parent && !parent.existing && parent.is_postable) parent.is_postable = 0;
      byCode.set(t.code, acc);
      autoParents.push(acc);
      parent = acc;
    }
    return parent;
  };

  for (const fa of sorted) {
    const it = { code: fa.code, file_name: fa.name, has_lines: fa.has_lines, summary: fa.summary, error: null, post_error: null };
    items.set(fa.code, it);
    const ex = byCode.get(fa.code);
    if (ex?.existing) {
      it.action = ex.name === fa.name ? 'exists' : renameToFile ? 'rename' : 'exists';
      it.id = ex.id; it.existing_name = ex.name; it.category = ex.category;
      continue;
    }
    it.action = 'create';
    const fail = (msg) => { it.error = msg; failed.set(fa.code, fa.name); };
    // 找上層：代碼開頭相同、最長的（既有科目或這次要新增的科目）；如果最近的上層這次建立不了，這個科目也不能建
    let parent = null, blocked = null;
    for (let len = fa.code.length - 1; len >= 1 && !parent && !blocked; len--) {
      const c = fa.code.slice(0, len);
      if (failed.has(c)) blocked = c; else parent = byCode.get(c) || null;
    }
    if (blocked) { fail(`上層科目 ${blocked} ${failed.get(blocked)} 建立不了，所以這個科目也不能建立`); continue; }
    // 沒有上層、或最近的上層是剛剛自動補建的（例如只補了 1 資產），依預設科目表補到最接近的那一層（例如 1101 現金）
    if (!parent || parent.auto) parent = addTemplateParents(fa.code) || parent;
    if (!parent) { fail(`找不到上層科目（新系統沒有代碼開頭為 ${fa.code[0]} 的科目，預設科目表也沒有這一類）`); continue; }
    it.parent_code = parent.code; it.parent_name = parent.name;
    it.category = parent.category;
    if (!parent.is_active) { fail(`上層科目 ${parent.code} ${parent.name} 已停用`); continue; }
    if (parent.existing && parent.is_postable) {
      if (used.has(parent.id)) { fail(`上層科目 ${parent.code} ${parent.name} 已經有傳票使用，不能在底下新增子科目`); continue; }
      if (fileCodes.has(parent.code) && items.get(parent.code)?.has_lines) { fail(`上層科目 ${parent.code} ${parent.name} 在原系統也有直接記帳的分錄，新系統的統制科目不能記帳`); continue; }
      toControl.set(parent.id, { code: parent.code, name: parent.name });
    }
    const acc = {
      id: uuid(), code: fa.code, name: fa.name, category: parent.category, normal_balance: parent.normal_balance,
      parent_id: parent.id, level: parent.level + 1, is_postable: 1, is_active: 1, existing: false,
    };
    // 新增的上層科目有了子科目，就變成統制科目
    if (!parent.existing && parent.is_postable) parent.is_postable = 0;
    byCode.set(fa.code, acc);
    it.id = acc.id; it.new = acc;
  }

  const canPost = (a) => !!a && a.is_postable && a.is_active && !toControl.has(a.id);
  for (const it of items.values()) {
    if (it.error || it.summary) continue;
    const a = byCode.get(it.code);
    it.postable = canPost(a);
    if (it.postable) continue;
    it.post_error = !a.is_active ? '這個科目在新系統已停用，請先到「會計科目」啟用'
      : (a.existing && !toControl.has(a.id) && !a.is_postable) ? '這個科目在新系統是統制科目，不能直接記帳'
      : '這個科目底下有子科目（統制科目），不能直接記帳';
  }

  const list = [...items.values()].sort((a, b) => (a.code < b.code ? -1 : 1));
  return {
    items: list,
    to_control: [...toControl.values()],
    // 依預設科目表自動補建的上層科目（只有實際用得到的才會建立）
    auto_parents: autoParents.map((a) => ({ code: a.code, name: a.name })).sort((a, b) => (a.code < b.code ? -1 : 1)),
    autoParents,
    // 建立不了的科目
    errors: list.filter((x) => x.error).map((x) => `${x.code} ${x.file_name}：${x.error}`),
    // 有分錄、但不能直接記帳的科目
    post_errors: list.filter((x) => x.post_error && x.has_lines).map((x) => `${x.code} ${x.file_name}：${x.post_error}`),
    counts: {
      create: list.filter((x) => x.action === 'create' && !x.error).length,
      exists: list.filter((x) => x.action === 'exists').length,
      rename: list.filter((x) => x.action === 'rename').length,
      failed: list.filter((x) => x.error).length,
      auto_parents: autoParents.length,
    },
    postableCodes: new Set([...byCode.values()].filter(canPost).map((a) => a.code)),
  };
}

export async function plan(db, org, body) {
  const accounts = parseAccounts(body.accounts);
  const p = await planAccounts(db, org, accounts, { renameToFile: body.rename_to_file !== false });
  // 原系統傳票號碼已經在新系統裡的（重複匯入），會略過
  const numbers = Array.isArray(body.numbers) ? body.numbers.filter((n) => typeof n === 'string').slice(0, MAX_LINES) : [];
  let duplicates = [];
  for (let i = 0; i < numbers.length; i += 5000) {
    const rows = (await db.prepare(`SELECT value AS n FROM json_each(?2) WHERE value IN (SELECT number FROM vouchers WHERE org_id = ?1)`)
      .bind(org.id, JSON.stringify(numbers.slice(i, i + 5000))).all()).results;
    duplicates.push(...rows.map((r) => r.n));
  }
  const { n: posted } = await db.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE org_id = ? AND status IN ('posted','reversed')").bind(org.id).first();
  const { postableCodes, autoParents, ...rest } = p;
  return { ...rest, duplicates, existing_posted_vouchers: posted };
}

// ---------- 問題報告 ----------
// 瀏覽器在預覽時整理出的「不能匯入」清單，跟著批次存起來，之後在匯入紀錄裡還可以再匯出 Excel。
// 只保留固定欄位，字串截短；太大的話只留前面的部分並標記 truncated。
const MAX_REPORT_BYTES = 1_500_000;
const LEVELS = new Set(['skip', 'warn']);
const text = (v, max) => (v == null ? '' : String(v).slice(0, max));
const amt = (v) => (Number.isInteger(v) && Math.abs(v) <= MAX_AMOUNT ? v : 0);
function cleanIssue(x) {
  return {
    level: LEVELS.has(x?.level) ? x.level : 'skip', category: text(x?.category, 40), code: text(x?.code, 20), name: text(x?.name, 100),
    number: text(x?.number, 60), date: text(x?.date, 10), debit: amt(x?.debit), credit: amt(x?.credit), where: text(x?.where, 80),
    detail: text(x?.detail, 600), hint: text(x?.hint, 300), source: x?.source === 'opening' ? 'opening' : undefined,
  };
}
function cleanLine(x) {
  return {
    number: text(x?.number, 60), date: text(x?.date, 10), code: text(x?.code, 20), name: text(x?.name, 100), memo: text(x?.memo, 200),
    debit: amt(x?.debit), credit: amt(x?.credit), where: text(x?.where, 80), reason: text(x?.reason, 300),
  };
}
function cleanReport(r) {
  if (!r || typeof r !== 'object') return null;
  const issues = (Array.isArray(r.issues) ? r.issues : []).slice(0, 20000).map(cleanIssue);
  const lines = (Array.isArray(r.lines) ? r.lines : []).slice(0, 50000).map(cleanLine);
  const out = { issues, lines, truncated: !!r.truncated || issues.length < (r.issues?.length || 0) || lines.length < (r.lines?.length || 0) };
  while (JSON.stringify(out).length > MAX_REPORT_BYTES && (out.lines.length || out.issues.length)) {
    if (out.lines.length) out.lines.length = Math.floor(out.lines.length * 0.7);
    else out.issues.length = Math.floor(out.issues.length * 0.7);
    out.truncated = true;
  }
  return out;
}

// 一次匯入的完整問題報告：預覽時的問題 ＋ 確認匯入時才知道的問題（期初開帳、最後把關略過的傳票）
export async function getReport(db, org, batchId) {
  const b = await getBatch(db, org, batchId);
  if (!['committed', 'rolled_back'].includes(b.status)) throw new HttpError(409, '這次匯入還沒有完成');
  const rep = b.report_json ? JSON.parse(b.report_json) : { issues: [], lines: [], truncated: false };
  const result = b.result_json ? JSON.parse(b.result_json) : {};
  // 期初開帳以確認匯入時的實際結果為準
  const issues = [...rep.issues.filter((x) => !(b.mode === 'full' && x.source === 'opening')), ...(result.issues || [])];
  return {
    id: b.id, source_name: b.source_name, source_kind: b.source_kind || 'gl', mode: b.mode, status: b.status, period_from: b.period_from, period_to: b.period_to,
    committed_at: b.committed_at, issues, lines: rep.lines || [], rows: rep.rows || [], truncated: !!rep.truncated,
    result: { ...result, issues: undefined },
  };
}

// ---------- 2. 建立批次 ----------
export async function createBatch(db, ctx, org, body) {
  const mode = body.mode === 'accounts' ? 'accounts' : 'full';
  const accounts = parseAccounts(body.accounts);
  const req = { accounts, rename_to_file: body.rename_to_file !== false, source_name: str(body.source_name, '檔名', { max: 200, required: false }) };
  if (mode === 'full') {
    req.period_from = isoDate(body.period_from, '資料期間開始');
    req.period_to = isoDate(body.period_to, '資料期間結束');
    if (req.period_from > req.period_to) throw new HttpError(400, '資料期間不正確');
    const codes = new Set(accounts.map((a) => a.code));
    req.openings = (Array.isArray(body.openings) ? body.openings : []).map((o) => {
      if (!codes.has(o?.code)) throw new HttpError(400, '期初餘額的科目不在科目清單裡');
      return { code: o.code, amount: int(o.amount, `${o.code} 期初`) };
    }).filter((o) => o.amount);
    // 上期結餘不平衡時不擋下：確認匯入時不建立期初開帳傳票，並列在問題報告裡
    req.expected = (Array.isArray(body.expected) ? body.expected : []).filter((e) => codes.has(e?.code) && Number.isInteger(e.closing))
      .map((e) => ({ code: e.code, closing: e.closing }));
    req.line_count = Number(body.line_count);
    if (!Number.isInteger(req.line_count) || req.line_count < 0 || req.line_count > MAX_LINES) throw new HttpError(400, `分錄筆數需在 1 到 ${MAX_LINES.toLocaleString()} 之間`);
    req.skipped_closing = Number(body.skipped_closing) || 0;
    req.skipped_problem = Math.max(0, Number(body.skipped_problem) || 0); // 瀏覽器端檢查出有問題、沒有上傳的傳票張數
  }
  // 科目有問題不擋下：確認匯入時只建立沒問題的科目，問題列在報告裡
  const report = cleanReport(body.report);

  const id = uuid();
  // 之前沒完成的批次一律作廢，並清掉暫存的分錄
  const stale = (await db.prepare("SELECT id FROM import_batches WHERE org_id = ? AND status = 'staging'").bind(org.id).all()).results;
  await db.batch([
    ...stale.flatMap((s) => [
      db.prepare('DELETE FROM import_lines WHERE batch_id = ?').bind(s.id),
      db.prepare("UPDATE import_batches SET status = 'abandoned' WHERE id = ? AND status = 'staging'").bind(s.id),
    ]),
    db.prepare(`INSERT INTO import_batches (id, org_id, mode, source_name, period_from, period_to, line_count, request_json, report_json, created_by)
                VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, org.id, mode, req.source_name, req.period_from ?? null, req.period_to ?? null, req.line_count ?? 0, JSON.stringify(req), report && JSON.stringify(report), ctx.user.id),
  ]);
  return { id, mode, max_chunk: MAX_CHUNK };
}

async function getBatch(db, org, id) {
  const b = await db.prepare('SELECT * FROM import_batches WHERE id = ? AND org_id = ?').bind(id, org.id).first();
  if (!b) throw new HttpError(404, '找不到這次匯入');
  return b;
}

// 把分錄寫進暫存區（一行 SQL 寫入一整批，避免逐筆寫入）
function stageStmt(db, batchId, startSeq, rows) {
  return db.prepare(
    `INSERT OR IGNORE INTO import_lines (batch_id, seq, number, voucher_date, fiscal_year, voucher_type, description, account_code, debit, credit, memo)
     SELECT ?1, ?2 + key, json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]'), json_extract(value,'$[3]'),
            json_extract(value,'$[4]'), json_extract(value,'$[5]'), json_extract(value,'$[6]'), json_extract(value,'$[7]'), json_extract(value,'$[8]')
     FROM json_each(?3)`
  ).bind(batchId, startSeq, JSON.stringify(rows));
}

// ---------- 3. 上傳分錄 ----------
// body: { start_seq, vouchers: [{ number, date, voucher_type, description, lines: [{ code, debit, credit, memo }] }] }
export async function uploadLines(db, org, batchId, body) {
  const b = await getBatch(db, org, batchId);
  if (b.status !== 'staging' || b.mode !== 'full') throw new HttpError(409, '這次匯入已經結束，請重新開始');
  const start = Number(body.start_seq);
  if (!Number.isInteger(start) || start < 0 || start >= b.line_count) throw new HttpError(400, '上傳位置不正確');
  if (!Array.isArray(body.vouchers)) throw new HttpError(400, '格式錯誤');
  const rows = [];
  for (const v of body.vouchers) {
    const number = str(v?.number, '傳票號碼', { max: 60 });
    const date = isoDate(v.date, `傳票 ${number}`);
    if (!TYPES.has(v.voucher_type)) throw new HttpError(400, `傳票 ${number} 種類不正確`);
    const desc = String(v.description || '').trim().slice(0, 300) || `原系統傳票 ${number}`;
    const fy = fiscalYear(date, org.fiscal_year_start_month);
    if (!Array.isArray(v.lines) || v.lines.length < 2) throw new HttpError(400, `傳票 ${number} 至少要有兩行分錄`);
    let d = 0, c = 0;
    for (const l of v.lines) {
      const code = String(l?.code || '');
      if (!/^\d{1,20}$/.test(code)) throw new HttpError(400, `傳票 ${number} 的科目代碼不正確`);
      const debit = int(l.debit || 0, `傳票 ${number}`), credit = int(l.credit || 0, `傳票 ${number}`);
      if (debit < 0 || credit < 0 || (debit > 0) === (credit > 0)) throw new HttpError(400, `傳票 ${number} 每一行只能填借方或貸方其中一邊`);
      d += debit; c += credit;
      rows.push([number, date, fy, v.voucher_type, desc, code, debit, credit, String(l.memo || '').trim().slice(0, 200) || null]);
    }
    if (d !== c) throw new HttpError(400, `傳票 ${number} 借貸不平衡`);
  }
  if (rows.length > MAX_CHUNK) throw new HttpError(400, `一次最多上傳 ${MAX_CHUNK} 行`);
  if (start + rows.length > b.line_count) throw new HttpError(400, '上傳的分錄比預計的多');
  await stageStmt(db, b.id, start, rows).run();
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM import_lines WHERE batch_id = ?').bind(b.id).first();
  return { received: n, total: b.line_count };
}

// ---------- 4. 確認匯入 ----------
export async function commit(db, ctx, org, batchId) {
  const b = await getBatch(db, org, batchId);
  if (b.status !== 'staging') throw new HttpError(409, b.status === 'committed' ? '這次匯入已經完成了' : '這次匯入已經結束，請重新開始');
  const req = JSON.parse(b.request_json);
  const p = await planAccounts(db, org, req.accounts, { renameToFile: req.rename_to_file });
  const at = now();
  const stmts = [];
  const result = { mode: b.mode, accounts_created: 0, accounts_renamed: 0, accounts_failed: p.counts.failed, vouchers: 0, lines: 0, skipped_duplicates: 0,
    skipped_problem: req.skipped_problem || 0, opening_voucher: null, issues: [] };
  const itemBy = new Map(p.items.map((x) => [x.code, x]));
  const why = (code) => { const it = itemBy.get(code); return it?.error ? `科目建立不了：${it.error}` : it?.post_error || '這個科目不能記帳'; };

  // 科目
  const newAccs = [...p.autoParents, ...p.items.filter((x) => x.new).map((x) => x.new)];
  const renames = p.items.filter((x) => x.action === 'rename').map((x) => ({ id: x.id, name: x.file_name }));
  if (p.to_control.length) {
    stmts.push(db.prepare(`UPDATE accounts SET is_postable = 0, updated_at = ?2 WHERE org_id = ?1 AND code IN (SELECT value FROM json_each(?3))`)
      .bind(org.id, at, JSON.stringify(p.to_control.map((x) => x.code))));
  }
  if (newAccs.length) {
    stmts.push(db.prepare(
      `INSERT INTO accounts (id, org_id, code, name, category, normal_balance, parent_id, level, is_postable, import_batch_id, description)
       SELECT json_extract(value,'$.id'), ?1, json_extract(value,'$.code'), json_extract(value,'$.name'), json_extract(value,'$.category'),
              json_extract(value,'$.normal_balance'), json_extract(value,'$.parent_id'), json_extract(value,'$.level'), json_extract(value,'$.is_postable'), ?2, COALESCE(json_extract(value,'$.description'), '由原系統匯入')
       FROM json_each(?3) ORDER BY json_extract(value,'$.level')`
    ).bind(org.id, b.id, JSON.stringify(newAccs)));
  }
  if (renames.length) {
    stmts.push(db.prepare(
      `UPDATE accounts SET name = (SELECT json_extract(value,'$.name') FROM json_each(?2) WHERE json_extract(value,'$.id') = accounts.id), updated_at = ?3
       WHERE org_id = ?1 AND id IN (SELECT json_extract(value,'$.id') FROM json_each(?2))`
    ).bind(org.id, JSON.stringify(renames), at));
  }
  result.accounts_created = newAccs.length;
  result.accounts_renamed = renames.length;

  if (b.mode === 'full') {
    const { n } = await db.prepare('SELECT COUNT(*) AS n FROM import_lines WHERE batch_id = ?').bind(b.id).first();
    if (n !== b.line_count) throw new HttpError(409, `分錄還沒有全部上傳（${n.toLocaleString()}／${b.line_count.toLocaleString()}），請重新匯入`);
    // 有問題的傳票不擋下整批，只略過那幾張（瀏覽器端已先過濾，這裡是最後一道把關，例如預覽後科目又被別人改過）
    const skip = new Map(); // 傳票號碼 → 原因
    const bad = (await db.prepare(
      `SELECT number, SUM(debit) AS d, SUM(credit) AS c, COUNT(*) AS n FROM import_lines WHERE batch_id = ?
       GROUP BY number HAVING SUM(debit) <> SUM(credit) OR COUNT(*) < 2 OR SUM(debit) = 0`
    ).bind(b.id).all()).results;
    for (const r of bad) skip.set(r.number, { reason: `借貸不平衡（借 ${r.d.toLocaleString()}／貸 ${r.c.toLocaleString()}）`, debit: r.d, credit: r.c });
    const badCodes = (await db.prepare(
      `SELECT number, GROUP_CONCAT(DISTINCT account_code) AS codes, SUM(debit) AS d, SUM(credit) AS c FROM import_lines
       WHERE batch_id = ?1 AND number IN (SELECT number FROM import_lines WHERE batch_id = ?1 AND account_code NOT IN (SELECT value FROM json_each(?2)))
       GROUP BY number`
    ).bind(b.id, JSON.stringify([...p.postableCodes])).all()).results;
    if (badCodes.length) {
      const offending = new Set((await db.prepare(
        `SELECT DISTINCT account_code AS c FROM import_lines WHERE batch_id = ?1 AND account_code NOT IN (SELECT value FROM json_each(?2))`
      ).bind(b.id, JSON.stringify([...p.postableCodes])).all()).results.map((r) => r.c));
      for (const r of badCodes) {
        const codes = r.codes.split(',').filter((c) => offending.has(c));
        if (!skip.has(r.number)) skip.set(r.number, { reason: codes.map((c) => `科目 ${c}：${why(c)}`).join('；'), debit: r.d, credit: r.c });
      }
    }
    if (skip.size) {
      const nums = [...skip.keys()];
      for (const [number, x] of skip) {
        if (result.issues.length >= 500) break;
        result.issues.push({ level: 'skip', category: '傳票未匯入', number, debit: x.debit, credit: x.credit, detail: x.reason,
          hint: '請修正後重新匯入同一個檔案（已匯入的傳票會自動略過），或在新系統手動補登這張傳票' });
      }
      stmts.push(db.prepare('DELETE FROM import_lines WHERE batch_id = ?1 AND number IN (SELECT value FROM json_each(?2))').bind(b.id, JSON.stringify(nums)));
      result.skipped_problem += skip.size;
    }

    // 期初開帳：原系統上期結餘 − 新系統在期初前一天已有的餘額
    const openDate = addDays(req.period_from, -1);
    const startFy = fiscalYear(req.period_from, org.fiscal_year_start_month);
    const have = Object.fromEntries((await db.prepare(
      `SELECT a.code, a.category, COALESCE(SUM(g.debit - g.credit), 0) AS all_b,
              COALESCE(SUM(CASE WHEN g.fiscal_year = ?3 THEN g.debit - g.credit ELSE 0 END), 0) AS fy_b
       FROM accounts a LEFT JOIN gl_entries g ON g.account_id = a.id AND g.entry_date < ?2
       WHERE a.org_id = ?1 GROUP BY a.id`
    ).bind(org.id, req.period_from, startFy).all()).results.map((r) => [r.code, BS.has(r.category) ? r.all_b : r.fy_b]));
    const fileOpen = new Map(req.openings.map((o) => [o.code, o.amount]));
    const openRows = [];
    const openSkipped = [];
    for (const it of p.items) {
      if (it.summary) continue;
      const diff = (fileOpen.get(it.code) || 0) - (have[it.code] || 0);
      if (!diff) continue;
      if (p.postableCodes.has(it.code)) openRows.push([it.code, diff]);
      else openSkipped.push({ it, diff });
    }
    for (const { it, diff } of openSkipped) {
      result.issues.push({ level: 'skip', category: '期初餘額無法開帳', code: it.code, name: it.file_name,
        debit: diff > 0 ? diff : 0, credit: diff < 0 ? -diff : 0, detail: why(it.code),
        hint: '修正這個科目後，重新匯入同一個檔案，系統會自動補開帳' });
    }
    const fileSum = req.openings.reduce((t, o) => t + o.amount, 0);
    const diffSum = openRows.reduce((t, r) => t + r[1], 0);
    if (diffSum !== 0) {
      const parts = [];
      if (fileSum !== 0) parts.push(`原系統的上期結餘本身借貸不平衡（相差 ${Math.abs(fileSum).toLocaleString()} 元），可能只匯出了部分科目`);
      if (openSkipped.length) parts.push(`有 ${openSkipped.length} 個科目的期初餘額不能開帳（見本報告「期初餘額無法開帳」）`);
      if (!parts.length) parts.push('新系統在期初以前已經有資料，和原系統的上期結餘對不起來，可能已經手動輸入過開帳傳票');
      result.issues.push({ level: 'skip', category: '期初開帳傳票未建立', date: openDate,
        debit: openRows.reduce((t, r) => t + (r[1] > 0 ? r[1] : 0), 0), credit: openRows.reduce((t, r) => t + (r[1] < 0 ? -r[1] : 0), 0),
        detail: `可以開帳的科目借貸相差 ${Math.abs(diffSum).toLocaleString()} 元，借貸不平衡的傳票不能過帳，所以整張期初開帳傳票都沒有建立。原因：${parts.join('；')}`,
        hint: '其他傳票已照常匯入。修正上述問題後，重新匯入同一個檔案，系統會自動補建期初開帳傳票（已匯入的傳票會略過，不會重複）' });
      result.opening_skipped = true;
    } else if (openRows.length) {
      const number = `匯入期初-${b.id.slice(0, 8)}`;
      const fy = fiscalYear(openDate, org.fiscal_year_start_month);
      const desc = `期初餘額（原系統 ${roc(req.period_from)} 的上期結餘）`;
      const rows = [...openRows.filter((r) => r[1] > 0), ...openRows.filter((r) => r[1] < 0)]
        .map(([code, amt]) => [number, openDate, fy, 'transfer', desc, code, amt > 0 ? amt : 0, amt < 0 ? -amt : 0, null]);
      stmts.unshift(stageStmt(db, b.id, 1_000_000_000, rows));
      result.opening_voucher = number;
    }

    const dup = await db.prepare(
      `SELECT COUNT(DISTINCT number) AS n FROM import_lines WHERE batch_id = ?2 AND number IN (SELECT number FROM vouchers WHERE org_id = ?1)
       AND number NOT IN (SELECT value FROM json_each(?3))`
    ).bind(org.id, b.id, JSON.stringify([...skip.keys()])).first();
    result.skipped_duplicates = dup.n;

    stmts.push(
      db.prepare(
        `INSERT INTO vouchers (id, org_id, voucher_type, voucher_date, fiscal_year, number, description, total, created_by, import_batch_id)
         SELECT lower(hex(randomblob(16))), ?1, MAX(voucher_type), MIN(voucher_date), MIN(fiscal_year), number,
                (SELECT i2.description FROM import_lines i2 WHERE i2.batch_id = ?2 AND i2.number = il.number ORDER BY i2.seq LIMIT 1),
                SUM(debit), ?3, ?2
         FROM import_lines il
         WHERE batch_id = ?2 AND NOT EXISTS (SELECT 1 FROM vouchers v WHERE v.org_id = ?1 AND v.number = il.number)
         GROUP BY number`
      ).bind(org.id, b.id, ctx.user.id),
      db.prepare(
        `INSERT INTO voucher_lines (id, voucher_id, org_id, line_no, account_id, debit, credit, memo)
         SELECT lower(hex(randomblob(16))), v.id, ?1, ROW_NUMBER() OVER (PARTITION BY il.number ORDER BY il.seq), a.id, il.debit, il.credit, il.memo
         FROM import_lines il
         JOIN vouchers v ON v.org_id = ?1 AND v.number = il.number AND v.import_batch_id = ?2
         JOIN accounts a ON a.org_id = ?1 AND a.code = il.account_code
         WHERE il.batch_id = ?2`
      ).bind(org.id, b.id),
      db.prepare(`UPDATE vouchers SET status = 'submitted', submitted_by = ?2, submitted_at = ?3 WHERE import_batch_id = ?1`).bind(b.id, ctx.user.id, at),
      db.prepare(`UPDATE vouchers SET status = 'posted', posted_by = ?2, posted_at = ?3, updated_at = ?3 WHERE import_batch_id = ?1`).bind(b.id, ctx.user.id, at),
      db.prepare(
        `INSERT INTO gl_entries (org_id, voucher_id, voucher_line_id, account_id, entry_date, fiscal_year, debit, credit)
         SELECT ?1, v.id, l.id, l.account_id, v.voucher_date, v.fiscal_year, l.debit, l.credit
         FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id
         WHERE v.import_batch_id = ?2 ORDER BY v.voucher_date, v.number, l.line_no`
      ).bind(org.id, b.id),
    );
  }

  stmts.push(
    db.prepare("UPDATE import_batches SET status = 'committed', committed_at = ?2 WHERE id = ?1 AND status = 'staging'").bind(b.id, at),
    // 如果同時有人按了兩次確認，第二次的批次狀態已經不是 staging，這一行會讓整批交易失敗
    db.prepare(`INSERT INTO import_lines (batch_id, seq, number, voucher_date, fiscal_year, voucher_type, description, account_code)
                SELECT ?1, -1, 'x', 'x', 0, 'x', 'x', NULL WHERE NOT EXISTS (SELECT 1 FROM import_batches WHERE id = ?1 AND committed_at = ?2)`).bind(b.id, at),
    db.prepare('DELETE FROM import_lines WHERE batch_id = ?').bind(b.id),
  );
  try {
    await db.batch(stmts);
  } catch (err) {
    console.error('import commit failed', err);
    const m = String(err.message);
    if (/NOT NULL|UNIQUE/i.test(m)) throw new HttpError(409, '這次匯入已經被處理過了，請重新整理');
    if (/balanced/i.test(m)) throw new HttpError(400, '有傳票借貸不平衡，匯入已取消，資料沒有任何變更');
    if (/postable/i.test(m)) throw new HttpError(400, '有分錄記在統制科目上，匯入已取消，資料沒有任何變更');
    throw err;
  }

  if (b.mode === 'full') {
    const c = await db.prepare(
      `SELECT COUNT(DISTINCT v.id) AS v, COUNT(l.id) AS l FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id WHERE v.import_batch_id = ?`
    ).bind(b.id).first();
    result.vouchers = c.v; result.lines = c.l;
    result.verify = await verify(db, org, req);
  }
  await db.batch([
    db.prepare('UPDATE import_batches SET result_json = ? WHERE id = ?').bind(JSON.stringify(result), b.id),
    auditStmt(db, ctx, { org_id: org.id, action: 'import', entity: 'import', entity_id: b.id,
      after: { source_name: req.source_name, period_from: req.period_from, period_to: req.period_to, ...result, issues: result.issues.length, verify: result.verify && { checked: result.verify.checked, matched: result.verify.matched } } }),
  ]);
  return { id: b.id, ...result };
}

// 匯入後核對：新系統在資料期間最後一天的每個科目餘額，和原系統是否一致
async function verify(db, org, req) {
  const to = req.period_to;
  const fy = fiscalYear(to, org.fiscal_year_start_month);
  const oneYear = fiscalYear(req.period_from, org.fiscal_year_start_month) === fy;
  const rows = (await db.prepare(
    `SELECT a.code, a.name, a.category, COALESCE(SUM(g.debit - g.credit), 0) AS all_b,
            COALESCE(SUM(CASE WHEN g.fiscal_year = ?3 THEN g.debit - g.credit ELSE 0 END), 0) AS fy_b
     FROM accounts a LEFT JOIN gl_entries g ON g.account_id = a.id AND g.entry_date <= ?2
     WHERE a.org_id = ?1 GROUP BY a.id`
  ).bind(org.id, to, fy).all()).results;
  const byCode = new Map(rows.map((r) => [r.code, r]));
  const mismatches = [];
  let checked = 0;
  for (const e of req.expected || []) {
    const r = byCode.get(e.code);
    if (!r) continue;
    const bs = BS.has(r.category);
    if (!bs && !oneYear) continue; // 跨學年度的檔案，收支科目每年歸零，不比對
    checked++;
    const actual = bs ? r.all_b : r.fy_b;
    if (actual !== e.closing) mismatches.push({ code: e.code, name: r.name, expected: e.closing, actual });
  }
  return { as_of: to, checked, matched: checked - mismatches.length, mismatches: mismatches.slice(0, 50) };
}

// ---------- 紀錄與復原 ----------
export async function listBatches(db, org) {
  const rows = (await db.prepare(
    `SELECT b.id, b.mode, b.source_kind, b.status, b.source_name, b.period_from, b.period_to, b.line_count, b.result_json, b.created_at, b.committed_at, b.rolled_back_at,
            COALESCE(json_array_length(b.report_json, '$.issues'), 0) AS report_issues,
            u.email AS created_by_email, r.email AS rolled_back_by_email
     FROM import_batches b JOIN users u ON u.id = b.created_by LEFT JOIN users r ON r.id = b.rolled_back_by
     WHERE b.org_id = ? AND b.status IN ('committed','rolled_back') ORDER BY b.created_at DESC LIMIT 50`
  ).bind(org.id).all()).results;
  const latest = rows.filter((r) => r.status === 'committed' && r.mode === 'full').sort((a, b) => (a.committed_at < b.committed_at ? 1 : -1))[0];
  return rows.map(({ result_json, report_issues, ...r }) => {
    const result = result_json ? JSON.parse(result_json) : null;
    const serverIssues = result?.issues?.length || 0;
    if (result) delete result.issues;
    // 報告裡的期初開帳問題以確認匯入時的結果為準，所以這裡的數字是概略值，只用來決定要不要顯示「問題報告」
    return { ...r, result, issue_count: report_issues + serverIssues, can_rollback: r.id === latest?.id };
  });
}

export async function rollback(db, ctx, org, batchId, body) {
  const b = await getBatch(db, org, batchId);
  if (b.status !== 'committed') throw new HttpError(409, '這次匯入不能復原');
  if (b.mode !== 'full') throw new HttpError(400, '只建立科目的匯入不需要復原；不用的科目請到「會計科目」停用');
  const latest = await db.prepare("SELECT id FROM import_batches WHERE org_id = ? AND status = 'committed' AND mode = 'full' ORDER BY committed_at DESC LIMIT 1").bind(org.id).first();
  if (latest?.id !== b.id) throw new HttpError(409, '只能復原最近一次的匯入，請先復原比較新的那一次');
  const touched = await db.prepare(
    `SELECT number FROM vouchers WHERE import_batch_id = ? AND (status <> 'posted' OR reversed_by_id IS NOT NULL) LIMIT 1`
  ).bind(b.id).first();
  if (touched) throw new HttpError(409, `匯入的傳票 ${touched.number} 已經被沖銷，不能整批復原`);
  const reason = str(body.reason, '復原原因', { max: 300 });
  const at = now();
  const n = await db.prepare('SELECT COUNT(*) AS n FROM vouchers WHERE import_batch_id = ?').bind(b.id).first();
  await db.batch([
    db.prepare("UPDATE import_batches SET status = 'rolling_back' WHERE id = ? AND status = 'committed'").bind(b.id),
    db.prepare('DELETE FROM gl_entries WHERE voucher_id IN (SELECT id FROM vouchers WHERE import_batch_id = ?)').bind(b.id),
    db.prepare('DELETE FROM voucher_lines WHERE voucher_id IN (SELECT id FROM vouchers WHERE import_batch_id = ?)').bind(b.id),
    db.prepare('DELETE FROM vouchers WHERE import_batch_id = ?').bind(b.id),
    db.prepare("UPDATE import_batches SET status = 'rolled_back', rolled_back_by = ?, rolled_back_at = ? WHERE id = ? AND status = 'rolling_back'").bind(ctx.user.id, at, b.id),
    auditStmt(db, ctx, { org_id: org.id, action: 'rollback', entity: 'import', entity_id: b.id, after: { source_name: b.source_name, vouchers: n.n, reason } }),
  ]);
  return { id: b.id, deleted_vouchers: n.n };
}
