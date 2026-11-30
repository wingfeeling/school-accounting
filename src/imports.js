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
export async function planAccounts(db, org, fileAccounts, { renameToFile = true } = {}) {
  const existing = (await db.prepare(
    'SELECT id, code, name, category, normal_balance, parent_id, level, is_postable, is_active FROM accounts WHERE org_id = ?'
  ).bind(org.id).all()).results;
  const byCode = new Map(existing.map((a) => [a.code, { ...a, existing: true }]));
  const used = new Set((await db.prepare('SELECT DISTINCT account_id FROM voucher_lines WHERE org_id = ?').bind(org.id).all()).results.map((r) => r.account_id));

  const sorted = [...fileAccounts].sort((a, b) => a.code.length - b.code.length || (a.code < b.code ? -1 : 1));
  const fileCodes = new Set(sorted.map((a) => a.code));
  const prefixes = new Set();
  for (const a of sorted) for (let len = 1; len < a.code.length; len++) prefixes.add(a.code.slice(0, len));
  const hasFileChild = (code) => prefixes.has(code);
  const items = new Map();
  const toControl = new Map(); // 會被改成統制科目的既有科目

  for (const fa of sorted) {
    const it = { code: fa.code, file_name: fa.name, has_lines: fa.has_lines, summary: fa.summary, error: null };
    items.set(fa.code, it);
    const ex = byCode.get(fa.code);
    if (ex?.existing) {
      it.action = ex.name === fa.name ? 'exists' : renameToFile ? 'rename' : 'exists';
      it.id = ex.id; it.existing_name = ex.name; it.category = ex.category;
      if (!ex.is_active && (fa.has_lines || hasFileChild(fa.code))) it.error = '這個科目在新系統已停用，請先到「會計科目」啟用';
      else if (fa.has_lines && !ex.is_postable && !toControl.has(ex.id)) it.error = '這個科目在新系統是統制科目，不能直接記帳';
      else if (fa.has_lines && hasFileChild(fa.code)) it.error = '這個科目底下還有子科目，不能直接記帳';
      continue;
    }
    // 找上層：代碼開頭相同、最長的（既有科目或這次要新增的科目）
    let parent = null;
    for (let len = fa.code.length - 1; len >= 1 && !parent; len--) parent = byCode.get(fa.code.slice(0, len)) || null;
    it.action = 'create';
    if (!parent) { it.error = `找不到上層科目（新系統沒有代碼開頭為 ${fa.code[0]} 的科目）`; continue; }
    it.parent_code = parent.code; it.parent_name = parent.name;
    it.category = parent.category;
    if (!parent.is_active) { it.error = `上層科目 ${parent.code} ${parent.name} 已停用`; continue; }
    if (parent.existing && parent.is_postable) {
      if (used.has(parent.id)) { it.error = `上層科目 ${parent.code} ${parent.name} 已經有傳票使用，不能在底下新增子科目`; continue; }
      if (fileCodes.has(parent.code) && items.get(parent.code)?.has_lines) { it.error = `上層科目 ${parent.code} 也有直接記帳的分錄`; continue; }
      toControl.set(parent.id, { code: parent.code, name: parent.name });
    }
    const acc = {
      id: uuid(), code: fa.code, name: fa.name, category: parent.category, normal_balance: parent.normal_balance,
      parent_id: parent.id, level: parent.level + 1, is_postable: hasFileChild(fa.code) ? 0 : 1, is_active: 1, existing: false,
    };
    if (!parent.existing && parent.is_postable) { parent.is_postable = 0; }
    byCode.set(fa.code, acc);
    it.id = acc.id; it.new = acc;
  }
  // 新增科目如果後來有子科目，要變成統制科目
  for (const it of items.values()) if (it.new && hasFileChild(it.code)) it.new.is_postable = 0;
  for (const it of items.values()) if (it.new && it.has_lines && !it.new.is_postable) it.error ||= '這個科目底下還有子科目，不能直接記帳';

  const list = [...items.values()].sort((a, b) => (a.code < b.code ? -1 : 1));
  return {
    items: list,
    to_control: [...toControl.values()],
    errors: list.filter((x) => x.error).map((x) => `${x.code} ${x.file_name}：${x.error}`),
    counts: {
      create: list.filter((x) => x.action === 'create' && !x.error).length,
      exists: list.filter((x) => x.action === 'exists').length,
      rename: list.filter((x) => x.action === 'rename').length,
    },
    postableCodes: new Set([...byCode.values()].filter((a) => a.is_postable && a.is_active && !toControl.has(a.id)).map((a) => a.code)),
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
  const { postableCodes, ...rest } = p;
  return { ...rest, duplicates, existing_posted_vouchers: posted };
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
    const sum = req.openings.reduce((t, o) => t + o.amount, 0);
    if (sum !== 0) throw new HttpError(400, `原系統的上期結餘借貸不平衡（相差 ${Math.abs(sum).toLocaleString()} 元），請確認匯出的是全部科目`);
    req.expected = (Array.isArray(body.expected) ? body.expected : []).filter((e) => codes.has(e?.code) && Number.isInteger(e.closing))
      .map((e) => ({ code: e.code, closing: e.closing }));
    req.line_count = Number(body.line_count);
    if (!Number.isInteger(req.line_count) || req.line_count < 1 || req.line_count > MAX_LINES) throw new HttpError(400, `分錄筆數需在 1 到 ${MAX_LINES.toLocaleString()} 之間`);
    req.skipped_closing = Number(body.skipped_closing) || 0;
  }
  const p = await planAccounts(db, org, accounts, { renameToFile: req.rename_to_file });
  if (p.errors.length) throw new HttpError(400, '科目有問題，不能匯入：' + p.errors.slice(0, 3).join('；'));

  const id = uuid();
  // 之前沒完成的批次一律作廢，並清掉暫存的分錄
  const stale = (await db.prepare("SELECT id FROM import_batches WHERE org_id = ? AND status = 'staging'").bind(org.id).all()).results;
  await db.batch([
    ...stale.flatMap((s) => [
      db.prepare('DELETE FROM import_lines WHERE batch_id = ?').bind(s.id),
      db.prepare("UPDATE import_batches SET status = 'abandoned' WHERE id = ? AND status = 'staging'").bind(s.id),
    ]),
    db.prepare(`INSERT INTO import_batches (id, org_id, mode, source_name, period_from, period_to, line_count, request_json, created_by)
                VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(id, org.id, mode, req.source_name, req.period_from ?? null, req.period_to ?? null, req.line_count ?? 0, JSON.stringify(req), ctx.user.id),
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
  if (p.errors.length) throw new HttpError(400, '科目有問題，不能匯入：' + p.errors.slice(0, 3).join('；'));
  const at = now();
  const stmts = [];
  const result = { mode: b.mode, accounts_created: 0, accounts_renamed: 0, vouchers: 0, lines: 0, skipped_duplicates: 0, opening_voucher: null };

  // 科目
  const newAccs = p.items.filter((x) => x.new).map((x) => x.new);
  const renames = p.items.filter((x) => x.action === 'rename').map((x) => ({ id: x.id, name: x.file_name }));
  if (p.to_control.length) {
    stmts.push(db.prepare(`UPDATE accounts SET is_postable = 0, updated_at = ?2 WHERE org_id = ?1 AND code IN (SELECT value FROM json_each(?3))`)
      .bind(org.id, at, JSON.stringify(p.to_control.map((x) => x.code))));
  }
  if (newAccs.length) {
    stmts.push(db.prepare(
      `INSERT INTO accounts (id, org_id, code, name, category, normal_balance, parent_id, level, is_postable, import_batch_id, description)
       SELECT json_extract(value,'$.id'), ?1, json_extract(value,'$.code'), json_extract(value,'$.name'), json_extract(value,'$.category'),
              json_extract(value,'$.normal_balance'), json_extract(value,'$.parent_id'), json_extract(value,'$.level'), json_extract(value,'$.is_postable'), ?2, '由原系統匯入'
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
    const bad = await db.prepare(
      `SELECT number FROM import_lines WHERE batch_id = ? GROUP BY number HAVING SUM(debit) <> SUM(credit) OR COUNT(*) < 2 OR SUM(debit) = 0 LIMIT 3`
    ).bind(b.id).all();
    if (bad.results.length) throw new HttpError(400, `傳票借貸不平衡：${bad.results.map((r) => r.number).join('、')}`);
    const codes = (await db.prepare('SELECT DISTINCT account_code AS c FROM import_lines WHERE batch_id = ?').bind(b.id).all()).results.map((r) => r.c);
    const notPostable = codes.filter((c) => !p.postableCodes.has(c));
    if (notPostable.length) throw new HttpError(400, `這些科目不能記帳：${notPostable.slice(0, 5).join('、')}`);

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
    for (const it of p.items) {
      if (it.summary || !p.postableCodes.has(it.code)) continue;
      const diff = (fileOpen.get(it.code) || 0) - (have[it.code] || 0);
      if (diff) openRows.push([it.code, diff]);
    }
    const diffSum = openRows.reduce((t, r) => t + r[1], 0);
    if (diffSum !== 0) throw new HttpError(400, '期初餘額和新系統現有的資料對不起來，請確認是否已經手動輸入過開帳傳票');
    if (openRows.length) {
      const number = `匯入期初-${b.id.slice(0, 8)}`;
      const fy = fiscalYear(openDate, org.fiscal_year_start_month);
      const desc = `期初餘額（原系統 ${roc(req.period_from)} 的上期結餘）`;
      const rows = [...openRows.filter((r) => r[1] > 0), ...openRows.filter((r) => r[1] < 0)]
        .map(([code, amt]) => [number, openDate, fy, 'transfer', desc, code, amt > 0 ? amt : 0, amt < 0 ? -amt : 0, null]);
      stmts.unshift(stageStmt(db, b.id, 1_000_000_000, rows));
      result.opening_voucher = number;
    }

    const dup = await db.prepare(
      'SELECT COUNT(DISTINCT number) AS n FROM import_lines WHERE batch_id = ?2 AND number IN (SELECT number FROM vouchers WHERE org_id = ?1)'
    ).bind(org.id, b.id).first();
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
      after: { source_name: req.source_name, period_from: req.period_from, period_to: req.period_to, ...result, verify: result.verify && { checked: result.verify.checked, matched: result.verify.matched } } }),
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
    `SELECT b.id, b.mode, b.status, b.source_name, b.period_from, b.period_to, b.line_count, b.result_json, b.created_at, b.committed_at, b.rolled_back_at,
            u.email AS created_by_email, r.email AS rolled_back_by_email
     FROM import_batches b JOIN users u ON u.id = b.created_by LEFT JOIN users r ON r.id = b.rolled_back_by
     WHERE b.org_id = ? AND b.status IN ('committed','rolled_back') ORDER BY b.created_at DESC LIMIT 50`
  ).bind(org.id).all()).results;
  const latest = rows.filter((r) => r.status === 'committed' && r.mode === 'full').sort((a, b) => (a.committed_at < b.committed_at ? 1 : -1))[0];
  return rows.map(({ result_json, ...r }) => ({ ...r, result: result_json ? JSON.parse(result_json) : null, can_rollback: r.id === latest?.id }));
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
