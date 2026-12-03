// 客戶供應商對照表：新增、修改、停用，以及用 Excel 一次匯入
//
// 規則：
//   - 代號每校唯一，建立後不能修改（傳票分錄是用它記錄的）；不用的請停用，不能刪除
//   - 匯入時：代號在新系統已經有了 → 略過（不會修改原本的資料）；同一個檔案裡重複 → 只匯入第一列
//   - 沒有代號或沒有名稱的列不匯入；個別欄位格式錯誤（例如統一編號不是 8 位數）→ 這一列照樣匯入，
//     但那個欄位留空，列在報告裡請人工補上
//   - 每次匯入都留下報告（摘要、問題清單、逐列結果），之後可以再匯出 Excel

import { HttpError, now, uuid, str, auditStmt } from './util.js';
import { FIELDS, FIELD_KEYS, EDIT_KEYS, KINDS, checkParty } from '../public/party-fields.js';

export const MAX_ROWS = 5000;
const COLS = FIELD_KEYS.join(', ');

export async function list(db, org) {
  return (await db.prepare(
    `SELECT p.id, ${FIELD_KEYS.map((k) => 'p.' + k).join(', ')}, p.is_active, p.created_at, p.updated_at,
            EXISTS (SELECT 1 FROM voucher_lines l WHERE l.party_id = p.id) AS used
     FROM parties p WHERE p.org_id = ? ORDER BY p.code`
  ).bind(org.id).all()).results;
}

async function getParty(db, org, id) {
  const p = await db.prepare('SELECT * FROM parties WHERE id = ? AND org_id = ?').bind(id, org.id).first();
  if (!p) throw new HttpError(404, '找不到這個客戶供應商');
  return p;
}

// 手動新增／修改：任何欄位有錯就擋下
async function validate(db, org, body, selfCode) {
  const { value, errors, warnings } = checkParty(body);
  if (!value.code) throw new HttpError(400, '請填客戶供應商代號');
  if (!value.short_name) throw new HttpError(400, '請填客戶供應商簡稱或全稱');
  if (errors.length) throw new HttpError(400, errors.map((e) => e[1]).join('；'));
  if (!value.kind) value.kind = 'both';
  if (value.bill_to && value.bill_to !== (selfCode ?? value.code)) {
    const b = await db.prepare('SELECT 1 FROM parties WHERE org_id = ? AND code = ?').bind(org.id, value.bill_to).first();
    if (!b) throw new HttpError(400, `請款客戶「${value.bill_to}」不存在，請填已經建立的客戶供應商代號`);
  }
  if (value.bill_to === (selfCode ?? value.code)) value.bill_to = null;
  return { value, warnings: warnings.map((w) => w[1]) };
}

export async function create(db, ctx, org, body) {
  const { value, warnings } = await validate(db, org, body);
  const dup = await db.prepare('SELECT short_name FROM parties WHERE org_id = ? AND code = ?').bind(org.id, value.code).first();
  if (dup) throw new HttpError(409, `代號 ${value.code} 已經有了（${dup.short_name}）`);
  const id = uuid();
  try {
    await db.batch([
      db.prepare(`INSERT INTO parties (id, org_id, ${COLS}) VALUES (?, ?, ${FIELD_KEYS.map(() => '?').join(', ')})`)
        .bind(id, org.id, ...FIELD_KEYS.map((k) => value[k] ?? null)),
      auditStmt(db, ctx, { org_id: org.id, action: 'create', entity: 'party', entity_id: id, after: value }),
    ]);
  } catch (err) {
    if (/UNIQUE/i.test(String(err.message))) throw new HttpError(409, `代號 ${value.code} 已經有了`);
    throw err;
  }
  return { ...(await getParty(db, org, id)), warnings };
}

export async function update(db, ctx, org, id, body) {
  const before = await getParty(db, org, id);
  if (body.code !== undefined && String(body.code).trim() !== before.code) throw new HttpError(400, '代號建立後不能修改，請新增一筆並停用舊的');
  const merged = { ...before, ...Object.fromEntries(EDIT_KEYS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]])), code: before.code };
  const { value, warnings } = await validate(db, org, merged, before.code);
  const isActive = body.is_active === undefined ? before.is_active : (body.is_active ? 1 : 0);
  if (!isActive && before.is_active) {
    const draft = await db.prepare(
      `SELECT v.number, v.description FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
       WHERE l.party_id = ? AND v.status IN ('draft','submitted') LIMIT 1`).bind(id).first();
    if (draft) throw new HttpError(400, `還有處理中的傳票用到這個客戶供應商（${draft.number || '未編號'}「${draft.description}」），請先處理完再停用`);
  }
  const at = now();
  await db.batch([
    db.prepare(`UPDATE parties SET ${EDIT_KEYS.map((k) => `${k} = ?`).join(', ')}, is_active = ?, updated_at = ? WHERE id = ? AND org_id = ?`)
      .bind(...EDIT_KEYS.map((k) => value[k] ?? null), isActive, at, id, org.id),
    auditStmt(db, ctx, { org_id: org.id, action: 'update', entity: 'party', entity_id: id,
      before: Object.fromEntries([...FIELD_KEYS, 'is_active'].map((k) => [k, before[k]])), after: { ...value, is_active: isActive } }),
  ]);
  return { ...(await getParty(db, org, id)), warnings };
}

// ---------- 匯入 ----------

const HINT = {
  nocode: '請填上客戶供應商代號後，重新匯入同一個檔案（已經匯入的會自動略過）',
  noname: '這一列只有代號、沒有名稱，可能是原系統的空白或測試資料。需要的話請補上名稱後重新匯入，或在系統裡手動新增',
  code: '代號只能用英文字母、數字和 - _ . /，最多 30 個字。請修正後重新匯入',
  dup: '同一個代號在檔案裡出現兩次以上，只匯入第一列。請確認是否為同一個對象',
  exists: '新系統已經有這個代號，這一列略過，原本的資料不會被修改。如果要更新資料，請到「客戶供應商」直接修改',
  field: '這一列已經匯入，但這個欄位格式不正確，所以沒有存進去。請到「客戶供應商」補上正確的資料',
  taxid: '這一列已經匯入，統一編號也照原樣存了。請和對方的發票或公司登記資料核對',
  billto: '這一列已經匯入，但請款客戶的代號在新系統和檔案裡都找不到，所以留空。請到「客戶供應商」補上',
  kind: '這一列已經匯入，類別看不懂，所以用匯入時選的預設類別。需要的話請到「客戶供應商」修改',
};

export async function planImport(db, org, body) {
  const raw = body.rows;
  if (!Array.isArray(raw) || !raw.length) throw new HttpError(400, '檔案裡沒有任何客戶供應商資料');
  if (raw.length > MAX_ROWS) throw new HttpError(400, `一次最多匯入 ${MAX_ROWS.toLocaleString()} 筆，請分成幾個檔案`);
  const defaultKind = KINDS[body.default_kind] ? body.default_kind : 'both';
  const existing = new Map((await db.prepare('SELECT code, short_name FROM parties WHERE org_id = ?').bind(org.id).all()).results.map((p) => [p.code, p.short_name]));

  const issues = []; const rows = []; const create = [];
  const seen = new Map();
  const issue = (r, level, category, detail, hint) => issues.push({ level, category, row: r.row, code: r.code, name: r.name, detail, hint });
  const parsed = raw.map((r, i) => {
    const { value, errors, warnings } = checkParty(r && typeof r === 'object' ? r : {});
    return { row: Number.isInteger(r?.row) && r.row > 0 ? r.row : i + 2, value, errors, warnings, code: value.code || '', name: value.short_name || '' };
  });
  const fileCodes = new Set(parsed.map((p) => p.value.code).filter(Boolean));

  for (const p of parsed) {
    const res = { row: p.row, code: p.code, name: p.value.full_name || p.name, status: 'skip', note: '' };
    rows.push(res);
    const skip = (category, detail, hint) => { issue(p, 'skip', category, detail, hint); res.note = detail; };
    const codeErr = p.errors.find((e) => e[0] === 'code');
    if (!p.value.code) { skip('資料不完整', '沒有客戶供應商代號', HINT.nocode); continue; }
    if (codeErr) { skip('代號格式錯誤', codeErr[1], HINT.code); continue; }
    if (seen.has(p.code)) { skip('檔案裡重複', `和第 ${seen.get(p.code)} 列的代號相同`, HINT.dup); res.status = 'dup'; continue; }
    seen.set(p.code, p.row);
    if (existing.has(p.code)) {
      const same = existing.get(p.code) === p.name || existing.get(p.code) === p.value.full_name;
      issue(p, 'skip', '代號已存在', same ? '新系統已經有這個客戶供應商' : `新系統已經有這個代號，簡稱是「${existing.get(p.code)}」（檔案寫的是「${p.value.full_name || p.name}」）`, same ? '不用處理，這一列略過' : HINT.exists);
      Object.assign(res, { status: 'exists', note: '新系統已經有這個代號，略過' });
      continue;
    }
    if (!p.value.short_name) { skip('資料不完整', '沒有客戶供應商名稱（簡稱和全稱都是空白）', HINT.noname); continue; }
    const nameErr = p.errors.find((e) => e[0] === 'short_name' || e[0] === 'full_name');
    if (nameErr) { skip('資料格式錯誤', nameErr[1], '請把名稱縮短後重新匯入（簡稱最多 40 個字、全稱最多 120 個字）'); continue; }

    const v = { ...p.value, id: uuid() };
    const notes = [];
    for (const [key, msg] of p.errors) {
      if (key === 'kind') { issue(p, 'warn', '類別看不懂', msg, HINT.kind); notes.push('類別用預設值'); continue; }
      issue(p, 'warn', '欄位格式錯誤', `${msg}，這個欄位沒有匯入`, HINT.field); notes.push(`${FIELDS.find((f) => f.key === key)?.label || key}沒有匯入`);
    }
    for (const [, msg] of p.warnings) { issue(p, 'warn', '統一編號請核對', msg, HINT.taxid); notes.push('統一編號請核對'); }
    if (!v.kind) v.kind = defaultKind;
    if (v.bill_to === v.code) v.bill_to = null;
    if (v.bill_to && !existing.has(v.bill_to) && !fileCodes.has(v.bill_to)) {
      issue(p, 'warn', '找不到請款客戶', `請款客戶代號「${v.bill_to}」在新系統和檔案裡都沒有`, HINT.billto);
      notes.push('請款客戶留空'); v.bill_to = null;
    }
    create.push(v);
    Object.assign(res, { status: 'create', note: notes.length ? `新增（${notes.join('、')}）` : '新增', kind: v.kind });
  }
  // 請款客戶指到檔案裡沒有成功匯入的列
  const ok = new Set([...existing.keys(), ...create.map((v) => v.code)]);
  for (const v of create) {
    if (v.bill_to && !ok.has(v.bill_to)) {
      const r = rows.find((x) => x.code === v.code && x.status === 'create');
      issues.push({ level: 'warn', category: '找不到請款客戶', row: r?.row, code: v.code, name: v.short_name,
        detail: `請款客戶代號「${v.bill_to}」那一列沒有匯入`, hint: HINT.billto });
      v.bill_to = null;
    }
  }

  const ORDER = ['資料不完整', '代號格式錯誤', '資料格式錯誤', '檔案裡重複', '代號已存在', '欄位格式錯誤', '類別看不懂', '找不到請款客戶', '統一編號請核對'];
  const ord = (c) => { const i = ORDER.indexOf(c); return i < 0 ? 99 : i; };
  issues.sort((a, b) => ord(a.category) - ord(b.category) || (a.row ?? 1e9) - (b.row ?? 1e9));
  const c = (st) => rows.filter((r) => r.status === st).length;
  const counts = { total: rows.length, create: create.length, exists: c('exists'), dup: c('dup'), failed: c('skip'), warn: issues.filter((x) => x.level === 'warn').length };
  return { rows, issues, create, counts, default_kind: defaultKind };
}

const pub = (p) => ({ rows: p.rows, issues: p.issues, counts: p.counts, default_kind: p.default_kind });

export async function plan(db, org, body) {
  return pub(await planImport(db, org, body));
}

export async function commit(db, ctx, org, body) {
  const p = await planImport(db, org, body);
  const sourceName = str(body.source_name, '檔名', { max: 200, required: false });
  if (!p.create.length) throw new HttpError(400, p.counts.exists + p.counts.dup === p.counts.total ? '檔案裡的客戶供應商新系統都已經有了，沒有要新增的資料' : '沒有可以新增的資料，原因請看匯入報告');
  const id = uuid(); const at = now();
  const result = { created: p.create.length, ...p.counts };
  const report = { issues: p.issues, rows: p.rows, default_kind: p.default_kind };
  const json = JSON.stringify(p.create);
  try {
    await db.batch([
      db.prepare(`INSERT INTO party_imports (id, org_id, source_name, result_json, report_json, created_by, created_at) VALUES (?,?,?,?,?,?,?)`)
        .bind(id, org.id, sourceName, JSON.stringify(result), JSON.stringify(report), ctx.user.id, at),
      db.prepare(
        `INSERT INTO parties (id, org_id, import_id, ${COLS})
         SELECT json_extract(value,'$.id'), ?1, ?2, ${FIELD_KEYS.map((k) => `json_extract(value,'$.${k}')`).join(', ')} FROM json_each(?3)`
      ).bind(org.id, id, json),
      db.prepare(
        `INSERT INTO audit_log (org_id, actor_id, actor_email, action, entity, entity_id, after_json, ip)
         SELECT ?1, ?2, ?3, 'create', 'party', json_extract(value,'$.id'), json_set(value, '$.source', '匯入客戶供應商'), ?4 FROM json_each(?5)`
      ).bind(org.id, ctx.user.id, ctx.user.email ?? null, ctx.ip ?? null, json),
      auditStmt(db, ctx, { org_id: org.id, action: 'import', entity: 'party_import', entity_id: id, after: { source_name: sourceName, ...result } }),
    ]);
  } catch (err) {
    if (/UNIQUE/i.test(String(err.message))) throw new HttpError(409, '預覽之後客戶供應商有變動（可能有人同時新增了同一個代號），資料沒有任何變更。請重新匯入');
    throw err;
  }
  return { id, ...result, issues: p.issues, rows: p.rows };
}

export async function listImports(db, org) {
  return (await db.prepare(
    `SELECT i.id, i.source_name, i.result_json, i.created_at, u.email AS created_by_email
     FROM party_imports i JOIN users u ON u.id = i.created_by WHERE i.org_id = ? ORDER BY i.created_at DESC LIMIT 50`
  ).bind(org.id).all()).results.map(({ result_json, ...r }) => ({ ...r, result: JSON.parse(result_json || '{}') }));
}

export async function getReport(db, org, id) {
  const r = await db.prepare('SELECT source_name, created_at, result_json, report_json FROM party_imports WHERE id = ? AND org_id = ?').bind(id, org.id).first();
  if (!r) throw new HttpError(404, '找不到這次匯入');
  return { source_name: r.source_name, created_at: r.created_at, result: JSON.parse(r.result_json || '{}'), ...JSON.parse(r.report_json || '{}') };
}
