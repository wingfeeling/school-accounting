// 用 Excel 一次匯入會計科目
//
// 流程（Excel 在瀏覽器裡讀，後端只收整理好的每一列）：
//   1. plan  ：檢查每一列，回傳哪些會新增、哪些略過（已經有這個科目、資料有錯、上層建立不了…）
//   2. commit：再檢查一次，把可以新增的科目一次寫入（一個資料庫交易），並把逐列結果和問題報告存起來，
//              之後在「匯入紀錄」可以再匯出 Excel
//
// 規則：
//   - 科目代碼已經存在 → 略過（不會修改原本的科目），列在報告裡
//   - 上層科目：有填「上層科目代碼」就用它；沒填就找「代碼開頭相同、最長」的科目（新系統既有的、或同一份檔案裡的）
//   - 新系統和檔案裡都找不到上層：代碼只有 1 碼（1～5）的就建成最上層；其他依私立學校預設科目表自動補建上層
//   - 上層原本是明細科目 → 改成統制科目；但上層已經有傳票使用的話，這一列不能建立
//   - 某一列建立不了，它底下的子科目也不會建立（不會被放到錯的地方）

import { HttpError, now, uuid, str, auditStmt } from './util.js';
import { buildTemplate } from './coa-private-school.js';

const TEMPLATE = new Map(buildTemplate().map((a) => [a.code, a]));
const ROOT = { 1: ['asset', 'debit', '資產'], 2: ['liability', 'credit', '負債'], 3: ['equity', 'credit', '淨值'], 4: ['revenue', 'credit', '收益'], 5: ['expense', 'debit', '費用'] };
export const MAX_ROWS = 3000;

const YES = new Set(['是', 'y', 'yes', 'true', '1', 'v', '✓', '明細', '明細科目', '可記帳']);
const NO = new Set(['否', 'n', 'no', 'false', '0', 'x', '統制', '統制科目', '不可記帳']);
const DEBIT = new Set(['借', '借方', '借餘', 'd', 'dr', 'debit']);
const CREDIT = new Set(['貸', '貸方', '貸餘', 'c', 'cr', 'credit']);

// 全形數字、空白一律轉成半形
const norm = (v) => String(v ?? '').replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).replace(/　/g, ' ').trim();
const cut = (v, max) => norm(v).slice(0, max);

function parseRows(raw) {
  if (!Array.isArray(raw) || !raw.length) throw new HttpError(400, '檔案裡沒有任何科目');
  if (raw.length > MAX_ROWS) throw new HttpError(400, `一次最多匯入 ${MAX_ROWS.toLocaleString()} 個科目，請分成幾個檔案`);
  return raw.map((r, i) => ({
    row: Number.isInteger(r?.row) && r.row > 0 ? r.row : i + 2,
    code: cut(r?.code, 40), name: cut(r?.name, 200), parent_code: cut(r?.parent_code, 40),
    postable: cut(r?.postable, 20), normal: cut(r?.normal, 20), description: cut(r?.description, 600),
  }));
}

const HINT = {
  exists: '新系統已經有這個科目代碼，這一列略過，原本的科目不會被修改。如果要改名稱，請到「會計科目」修改',
  dup: '同一個代碼在檔案裡出現兩次以上，只匯入第一列。請刪除重複的列',
  code: '請把科目代碼改成只有數字（例如 1102101）。代碼很長時，Excel 可能把它變成科學記號，請把這一欄設成「文字」格式後重新輸入',
  name: '請填上科目名稱（最多 100 個字）',
  field: '請依範本的「填寫說明」修正後，重新匯入同一個檔案（已經建立的科目會自動略過）',
  parent: '請在檔案裡一併填上上層科目（例如要建 1102101，檔案裡或新系統要先有 1102），或修正「上層科目代碼」後重新匯入',
  blocked: '先修正上層科目的問題，再重新匯入同一個檔案（已經建立的科目會自動略過）',
  inactive: '請先到「會計科目」啟用上層科目，再重新匯入同一個檔案',
  used: '已經有傳票的明細科目不能變成統制科目。請改放在其他上層底下，或在同一層另外新增科目',
  root: '最上層只能是 1 資產、2 負債、3 淨值、4 收益、5 費用。請確認代碼的第一碼',
};

export async function planCoa(db, org, rawRows) {
  const rows = parseRows(rawRows);
  const existing = (await db.prepare(
    'SELECT id, code, name, category, normal_balance, parent_id, level, is_postable, is_active FROM accounts WHERE org_id = ?'
  ).bind(org.id).all()).results;
  const byCode = new Map(existing.map((a) => [a.code, { ...a, existing: true }]));
  const used = new Set((await db.prepare('SELECT DISTINCT account_id FROM voucher_lines WHERE org_id = ?').bind(org.id).all()).results.map((r) => r.account_id));

  const issues = [];
  const results = []; // 每一列的處理結果（依檔案順序）
  const failed = new Map(); // 建立不了的代碼 → 名稱
  const toControl = new Map(); // 會改成統制科目的既有科目
  const autoParents = [];
  const issue = (r, level, category, detail, hint, extra = {}) => issues.push({ level, category, row: r.row, code: r.code, name: r.name, detail, hint, ...extra });

  // 第一輪：欄位格式、檔案內重複、已經存在
  const seen = new Map();
  const todo = [];
  for (const r of rows) {
    const res = { row: r.row, code: r.code, name: r.name, parent_code: '', postable: null, normal_balance: null, status: 'skip', note: '' };
    results.push(res);
    const bad = (category, detail, hint) => { issue(r, 'skip', category, detail, hint); res.note = detail; if (/^\d{1,20}$/.test(r.code)) failed.set(r.code, r.name); };
    if (!r.code) { bad('資料不完整', '沒有填科目代碼', HINT.code); continue; }
    if (!/^\d{1,20}$/.test(r.code)) { bad('科目代碼格式錯誤', `科目代碼「${r.code}」${/e\+/i.test(r.code) ? '被 Excel 變成科學記號了' : r.code.length > 20 ? '超過 20 碼' : '只能是數字'}`, HINT.code); continue; }
    if (seen.has(r.code)) { issue(r, 'skip', '檔案裡重複', `和第 ${seen.get(r.code)} 列的代碼相同`, HINT.dup); res.note = `和第 ${seen.get(r.code)} 列重複`; continue; }
    seen.set(r.code, r.row);
    const ex = byCode.get(r.code);
    if (ex) {
      const same = ex.name === r.name || !r.name;
      issue(r, 'skip', '科目已存在', same ? '新系統已經有這個科目' : `新系統已經有這個代碼，名稱是「${ex.name}」（檔案寫的是「${r.name}」）`, same ? '不用處理，這一列略過' : HINT.exists);
      Object.assign(res, { status: 'exists', note: same ? '已經有這個科目，略過' : `已經有這個代碼（新系統名稱：${ex.name}），略過` });
      continue;
    }
    if (!r.name) { bad('資料不完整', '沒有填科目名稱', HINT.name); continue; }
    if (r.name.length > 100) { bad('資料格式錯誤', `科目名稱超過 100 個字（${r.name.length} 個字）`, HINT.name); continue; }
    if (r.parent_code && !/^\d{1,20}$/.test(r.parent_code)) { bad('資料格式錯誤', `上層科目代碼「${r.parent_code}」只能是數字`, HINT.field); continue; }
    if (r.parent_code && (!r.code.startsWith(r.parent_code) || r.code.length <= r.parent_code.length)) {
      bad('上層科目不正確', `科目代碼 ${r.code} 必須以上層科目代碼 ${r.parent_code} 開頭，而且比它長`, HINT.field); continue;
    }
    const pv = r.postable.toLowerCase();
    if (pv && !YES.has(pv) && !NO.has(pv)) { bad('資料格式錯誤', `「明細科目」欄填的是「${r.postable}」，只能填「是」或「否」`, HINT.field); continue; }
    const nv = r.normal.toLowerCase();
    if (nv && !DEBIT.has(nv) && !CREDIT.has(nv)) { bad('資料格式錯誤', `「正常餘額」欄填的是「${r.normal}」，只能填「借」或「貸」`, HINT.field); continue; }
    if (r.description.length > 300) { bad('資料格式錯誤', `說明超過 300 個字（${r.description.length} 個字）`, HINT.field); continue; }
    todo.push({ r, res, postable: pv ? (YES.has(pv) ? 1 : 0) : null, normal: nv ? (DEBIT.has(nv) ? 'debit' : 'credit') : null });
  }

  // 依預設科目表補建 parent 和 code 之間缺少的上層（例如只有 1 資產時，補 11 流動資產、1102 銀行存款），回傳最近的上層。
  // 只在上層是空的、或是這次才要新增的科目時使用，不會改動新系統原本的科目結構
  const fillTemplateParents = (parent, code) => {
    for (let len = (parent ? parent.code.length : 0) + 1; len < code.length; len++) {
      const t = TEMPLATE.get(code.slice(0, len));
      if (!t || byCode.has(t.code)) continue;
      const acc = { id: uuid(), code: t.code, name: t.name, category: t.category, normal_balance: t.normal_balance,
        parent_id: parent ? parent.id : null, level: parent ? parent.level + 1 : 1, is_postable: 0, is_active: 1, existing: false, auto: true,
        description: '匯入會計科目時，依私立學校預設科目表自動補建的上層科目' };
      if (parent && !parent.existing && parent.is_postable) {
        parent.is_postable = 0;
        if (parent.explicitPostable) controlWarn(parent, acc);
      }
      byCode.set(t.code, acc); autoParents.push(acc); parent = acc;
    }
    return parent;
  };
  // 檔案裡填「明細＝是」的科目，因為底下有子科目而改成統制
  const controlWarn = (parent, child) => {
    if (parent.warned) return;
    parent.warned = true;
    issues.push({ level: 'warn', category: '改為統制科目', row: parent.row, code: parent.code, name: parent.name,
      detail: `檔案裡「明細科目」填「是」，但底下還有子科目（例如 ${child.code} ${child.name}），所以建立成統制科目（不能直接記帳）`,
      hint: '有子科目的科目只能是統制科目。如果要直接記帳，請在底下新增一個明細科目' });
  };

  // 第二輪：短的代碼先處理，上層才會先建立
  todo.sort((a, b) => a.r.code.length - b.r.code.length || (a.r.code < b.r.code ? -1 : 1));
  const created = [];
  for (const t of todo) {
    const { r, res } = t;
    const fail = (category, detail, hint) => { issue(r, 'skip', category, detail, hint); res.note = detail; failed.set(r.code, r.name); };
    let parent = null, blocked = null;
    if (r.parent_code) {
      if (failed.has(r.parent_code)) blocked = r.parent_code;
      else parent = byCode.get(r.parent_code) || null;
      if (!parent && !blocked) { fail('找不到上層科目', `上層科目代碼 ${r.parent_code} 在新系統和這份檔案裡都沒有`, HINT.parent); continue; }
    } else {
      for (let len = r.code.length - 1; len >= 1 && !parent && !blocked; len--) {
        const c = r.code.slice(0, len);
        if (failed.has(c)) blocked = c; else parent = byCode.get(c) || null;
      }
    }
    if (blocked) { fail('上層科目建立不了', `上層科目 ${[blocked, failed.get(blocked)].filter(Boolean).join(' ')} 建立不了，所以這個科目也不能建立`, HINT.blocked); continue; }
    let acc;
    if (!parent && r.code.length === 1) {
      const root = ROOT[r.code];
      if (!root) { fail('找不到上層科目', `最上層科目代碼只能是 1～5，${r.code} 不是`, HINT.root); continue; }
      acc = { category: root[0], normal_balance: t.normal || root[1], parent_id: null, level: 1 };
    } else {
      if (!r.parent_code && (!parent || !parent.existing)) parent = fillTemplateParents(parent, r.code);
      if (!parent) {
        fail('找不到上層科目', ROOT[r.code[0]] ? `新系統和這份檔案裡都沒有 ${r.code} 的上層科目` : `代碼第一碼是 ${r.code[0]}，新系統沒有這一類科目（只有 1 資產～5 費用）`, ROOT[r.code[0]] ? HINT.parent : HINT.root);
        continue;
      }
      if (!parent.is_active) { fail('上層科目已停用', `上層科目 ${parent.code} ${parent.name} 已停用`, HINT.inactive); continue; }
      if (parent.existing && parent.is_postable) {
        if (used.has(parent.id)) { fail('上層科目已有傳票', `上層科目 ${parent.code} ${parent.name} 是明細科目，而且已經有傳票使用，不能在底下新增子科目`, HINT.used); continue; }
        if (!toControl.has(parent.id)) {
          toControl.set(parent.id, parent);
          issues.push({ level: 'warn', category: '上層改為統制科目', code: parent.code, name: parent.name, row: null,
            detail: `${parent.code} ${parent.name} 原本是明細科目，因為底下要新增 ${r.code} ${r.name} 等子科目，會改成統制科目（不能直接記帳）`,
            hint: '如果這個科目原本要直接記帳，請改用它底下的子科目記帳' });
        }
      }
      if (!parent.existing && parent.is_postable) {
        parent.is_postable = 0;
        if (parent.explicitPostable) controlWarn(parent, r);
      }
      acc = { category: parent.category, normal_balance: t.normal || parent.normal_balance, parent_id: parent.id, level: parent.level + 1 };
    }
    Object.assign(acc, { id: uuid(), code: r.code, name: r.name, is_postable: t.postable ?? 1, is_active: 1, existing: false,
      description: r.description || null, explicitPostable: t.postable === 1, row: r.row, parentCode: parent?.code || '', res });
    byCode.set(r.code, acc);
    created.push(acc);
  }

  // 最後的明細／統制狀態（子科目可能讓上層變成統制）寫回逐列結果
  for (const a of created) {
    Object.assign(a.res, { status: 'create', parent_code: a.parentCode, postable: a.is_postable, normal_balance: a.normal_balance,
      note: a.parentCode ? `新增，放在 ${a.parentCode} ${byCode.get(a.parentCode).name} 底下` : '新增（最上層）' });
  }
  if (autoParents.length) {
    for (const a of autoParents) {
      issues.push({ level: 'warn', category: '自動補建上層科目', row: null, code: a.code, name: a.name,
        detail: `新系統和檔案裡都沒有 ${a.code} 這一層，依私立學校預設科目表自動建立（統制科目）`,
        hint: '名稱之後可以到「會計科目」修改；如果要用學校自己的名稱，可以把這一層也填進檔案' });
    }
  }

  const ORDER = ['資料不完整', '科目代碼格式錯誤', '資料格式錯誤', '檔案裡重複', '上層科目不正確', '找不到上層科目', '上層科目已停用', '上層科目已有傳票', '上層科目建立不了', '科目已存在', '自動補建上層科目', '上層改為統制科目', '改為統制科目'];
  const ord = (c) => { const i = ORDER.indexOf(c); return i < 0 ? 99 : i; };
  issues.sort((a, b) => (a.level === b.level ? 0 : a.level === 'skip' ? -1 : 1) || ord(a.category) - ord(b.category) || (a.row ?? 1e9) - (b.row ?? 1e9) || (a.code < b.code ? -1 : 1));
  results.sort((a, b) => a.row - b.row);

  const exists = results.filter((x) => x.status === 'exists').length;
  return {
    rows: results,
    issues,
    created, autoParents, toControl: [...toControl.values()],
    auto_parents: autoParents.map((a) => ({ code: a.code, name: a.name })).sort((a, b) => (a.code < b.code ? -1 : 1)),
    to_control: [...toControl.values()].map((a) => ({ code: a.code, name: a.name })),
    counts: { total: rows.length, create: created.length, exists, failed: results.length - created.length - exists, auto_parents: autoParents.length, to_control: toControl.size },
  };
}

const pub = (p) => ({ rows: p.rows, issues: p.issues, auto_parents: p.auto_parents, to_control: p.to_control, counts: p.counts });

export async function plan(db, org, body) {
  return pub(await planCoa(db, org, body.rows));
}

export async function commit(db, ctx, org, body) {
  const p = await planCoa(db, org, body.rows);
  const sourceName = str(body.source_name, '檔名', { max: 200, required: false });
  if (!p.created.length && !p.autoParents.length) throw new HttpError(400, p.counts.exists === p.counts.total ? '檔案裡的科目新系統都已經有了，沒有要新增的科目' : '沒有可以新增的科目，原因請看問題報告');
  const at = now();
  const id = uuid();
  const accs = [...p.autoParents, ...p.created].map((a) => ({ id: a.id, code: a.code, name: a.name, category: a.category, normal_balance: a.normal_balance,
    parent_id: a.parent_id, level: a.level, is_postable: a.is_postable, description: a.description }));
  const result = { mode: 'accounts', kind: 'coa', accounts_created: accs.length, accounts_from_file: p.created.length, auto_parents: p.autoParents.length,
    to_control: p.toControl.length, skipped_exists: p.counts.exists, accounts_failed: p.counts.failed, total_rows: p.counts.total };
  const report = { issues: p.issues.slice(0, 20000), rows: p.rows.slice(0, 20000) };
  const stmts = [
    db.prepare(`INSERT INTO import_batches (id, org_id, mode, status, source_kind, source_name, request_json, result_json, report_json, created_by, committed_at)
                VALUES (?,?, 'accounts', 'committed', 'coa', ?,?,?,?,?,?)`)
      .bind(id, org.id, sourceName, JSON.stringify({ rows: body.rows.length }), JSON.stringify(result), JSON.stringify(report), ctx.user.id, at),
  ];
  if (p.toControl.length) {
    stmts.push(db.prepare(`UPDATE accounts SET is_postable = 0, updated_at = ?2 WHERE org_id = ?1 AND id IN (SELECT value FROM json_each(?3))
                           AND NOT EXISTS (SELECT 1 FROM voucher_lines l WHERE l.account_id = accounts.id)`)
      .bind(org.id, at, JSON.stringify(p.toControl.map((a) => a.id))));
    // 預覽之後才有人用這個科目記帳的話，上面那一行不會更新；這一行讓整批取消
    stmts.push(db.prepare(`INSERT INTO import_lines (batch_id, seq, number, voucher_date, fiscal_year, voucher_type, description, account_code)
                           SELECT ?1, -1, 'x', 'x', 0, 'x', 'x', NULL WHERE EXISTS (SELECT 1 FROM accounts WHERE id IN (SELECT value FROM json_each(?2)) AND is_postable = 1)`)
      .bind(id, JSON.stringify(p.toControl.map((a) => a.id))));
    for (const a of p.toControl) {
      stmts.push(auditStmt(db, ctx, { org_id: org.id, action: 'update', entity: 'account', entity_id: a.id,
        before: { code: a.code, name: a.name, is_postable: 1 }, after: { code: a.code, name: a.name, is_postable: 0, reason: '匯入會計科目時新增子科目，改為統制科目' } }));
    }
  }
  stmts.push(
    db.prepare(
      `INSERT INTO accounts (id, org_id, code, name, category, normal_balance, parent_id, level, is_postable, import_batch_id, description)
       SELECT json_extract(value,'$.id'), ?1, json_extract(value,'$.code'), json_extract(value,'$.name'), json_extract(value,'$.category'),
              json_extract(value,'$.normal_balance'), json_extract(value,'$.parent_id'), json_extract(value,'$.level'), json_extract(value,'$.is_postable'), ?2,
              json_extract(value,'$.description')
       FROM json_each(?3) ORDER BY json_extract(value,'$.level')`
    ).bind(org.id, id, JSON.stringify(accs)),
    // 每個新科目各一筆稽核紀錄
    db.prepare(
      `INSERT INTO audit_log (org_id, actor_id, actor_email, action, entity, entity_id, after_json, ip)
       SELECT ?1, ?2, ?3, 'create', 'account', json_extract(value,'$.id'), value, ?4 FROM json_each(?5)`
    ).bind(org.id, ctx.user.id, ctx.user.email ?? null, ctx.ip ?? null, JSON.stringify(accs.map((a) => ({ ...a, source: '匯入會計科目' })))),
    auditStmt(db, ctx, { org_id: org.id, action: 'import', entity: 'import', entity_id: id, after: { kind: '會計科目', source_name: sourceName, ...result } }),
  );
  try {
    await db.batch(stmts);
  } catch (err) {
    const m = String(err.message);
    if (/UNIQUE|NOT NULL/i.test(m)) throw new HttpError(409, '預覽之後科目表有變動（可能有人同時新增了科目），資料沒有任何變更。請重新預覽後再匯入');
    throw err;
  }
  return { id, ...result, issues: p.issues, rows: p.rows, auto_parent_list: pub(p).auto_parents, to_control_list: pub(p).to_control };
}
