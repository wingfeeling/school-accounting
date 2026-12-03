// 客戶供應商 Excel：範本（也用來匯出目前資料）、讀檔、匯入報告
// 瀏覽器與 Node 都能執行（測試直接載入這支檔案）。
//
// 讀檔支援兩種格式：
//   1. 本系統的範本或匯出檔（第 1 列是欄名，一列一筆）
//   2. 原會計系統印出來的「客戶供應商對照表」：每頁會重複校名、標題、列印日期、頁次和欄名，
//      這些表頭列會自動略過；認不得的欄位（例如等級、銷售折數）不匯入

import { FIELDS, KINDS, INVOICE_METHODS, norm } from './party-fields.js';

export const DATA_SHEET = '客戶供應商';
const MAX_ROWS = 5000;
const KIND_TEXT = { customer: '客戶', vendor: '供應商', both: '客戶兼供應商', other: '其他' };
const rocNow = () => { const d = new Date(); return `${d.getFullYear() - 1911}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`; };

const colType = (f) => (f.key === 'code' || f.type === 'taxid' || f.type === 'zip' || /phone|mobile|fax|pager/.test(f.key) ? 'code' : 'textfmt');
const colWidth = (f) => (/addr|full_name|note/.test(f.key) ? 36 : f.key === 'email' ? 26 : 16);
const header = (f) => f.label + (f.required ? '（必填）' : '');

function guideText(f) {
  if (f.key === 'code') return '必填。英文字母、數字和 - _ . /，最多 30 個字。建立後不能修改；新系統已經有的代號會略過。';
  if (f.key === 'short_name') return '簡稱和全稱至少填一個。最多 40 個字，輸入傳票時顯示這個名稱；空白時用全稱的前 40 個字。';
  if (f.key === 'full_name') return '最多 120 個字；空白時和簡稱相同。';
  if (f.key === 'kind') return `可以空白（匯入時可選預設類別）。可填：${Object.values(KIND_TEXT).join('、')}。`;
  if (f.type === 'taxid') return '8 位數字。檢查碼不正確時會在報告裡提醒，但仍會匯入。';
  if (f.type === 'zip') return '3～6 位數字。';
  if (f.type === 'num') return `${f.min} 到 ${f.max} 之間的數字。`;
  if (f.key === 'invoice_method') return `例如：${INVOICE_METHODS.join('、')}。`;
  return (f.hint ? f.hint + '。' : '') + `選填，最多 ${f.max} 個字。`;
}

// 範本；parties 有資料時就是「匯出目前的客戶供應商」
export function templateSheets(parties = [], { school = '' } = {}) {
  const col = (k) => FIELDS.findIndex((f) => f.key === k);
  return [
    {
      name: DATA_SHEET,
      columns: FIELDS.map((f) => ({ header: header(f), width: colWidth(f), type: colType(f) })),
      rows: parties.map((p) => FIELDS.map((f) => (f.key === 'kind' ? KIND_TEXT[p.kind] || '' : p[f.key] ?? ''))),
      validations: [
        { col: col('kind'), list: Object.values(KIND_TEXT), rows: MAX_ROWS },
        { col: col('invoice_method'), list: INVOICE_METHODS, rows: MAX_ROWS },
      ],
    },
    {
      name: '填寫說明',
      preface: [
        '客戶供應商對照表　填寫說明',
        school ? `學校：${school}` : null,
        `下載日期：${rocNow()}`,
        `1. 資料填在「${DATA_SHEET}」工作表第 2 列以後，一列一筆，第 1 列欄名請不要修改。`,
        '2. 新系統已經有的代號會略過，不會修改原本的資料；同一個代號在檔案裡重複，只匯入第一列。',
        '3. 個別欄位格式不對（例如統一編號不是 8 位數）時，這一筆照樣匯入，但那個欄位留空，列在匯入報告裡。',
        '4. 原會計系統匯出的「客戶供應商對照表」也可以直接匯入，不用改格式。',
        '',
      ].filter((x) => x !== null),
      columns: [{ header: '欄位', width: 22 }, { header: '填寫方式', width: 90, type: 'wrap' }],
      rows: FIELDS.map((f) => [f.label, guideText(f)]),
    },
  ];
}

// ---------- 讀檔 ----------

const key = (s) => norm(s).replace(/\s/g, '').replace(/（必填）|\(必填\)|[*:：]/g, '').replace(/（/g, '(').replace(/）/g, ')').toLowerCase();
const LABELS = new Map(FIELDS.map((f) => [key(f.label), f.key]));
// 原系統或其他常見寫法（由上往下比對，越特定的放越前面）
const ALIASES = [
  ['their_ref', /對方.*編號/],
  ['bill_to', /請款/],
  ['code', /^(客戶|供應商|客戶供應商|客供商|廠商)?(代號|代碼|編號)$/],
  ['short_name', /簡稱/],
  ['full_name', /全稱|^(公司|客戶|廠商|供應商|客供商)?名稱$/],
  ['kind', /類別|類型/],
  ['industry', /行業/],
  ['invoice_method', /開立/],
  ['tax_id', /統一編號|^統編$/],
  ['tax_reg_no', /稅籍/],
  ['email', /e-?mail|電子郵件/],
  ['owner', /負責人/],
  ['contact', /^聯絡人$/],
  ['title', /職稱/],
  ['contact_zip', /聯絡.*郵遞|^郵遞區號$/],
  ['ship_zip', /送貨.*郵遞/],
  ['invoice_zip', /發票.*郵遞/],
  ['ship_phone', /送貨.*電話|電話.*送貨/],
  ['invoice_phone', /發票.*電話|電話.*發票/],
  ['contact_addr', /^(聯絡)?地址$/],
  ['ship_addr', /^送貨地址$/],
  ['invoice_addr', /^發票地址$/],
  ['phone', /^(聯絡)?電話(\(聯絡地址\))?$/],
  ['mobile', /行動|手機/],
  ['fax', /傳真/],
  ['pager', /傳呼/],
  ['lng', /經度/],
  ['lat', /緯度/],
  ['note', /^(備註|說明)$/],
];

function headerMap(row) {
  const map = {};
  (row || []).forEach((v, i) => {
    const t = key(v);
    if (!t) return;
    let k = LABELS.get(t);
    if (!k || map[k] !== undefined) k = ALIASES.find(([a, re]) => map[a] === undefined && re.test(t))?.[0];
    if (k && map[k] === undefined) map[k] = i;
  });
  return map.code !== undefined && (map.short_name !== undefined || map.full_name !== undefined) ? map : null;
}

function cellText(v, f) {
  if (v == null) return '';
  let s = String(v).trim();
  // 統一編號被 Excel 存成數字時，前面的 0 會不見
  if (f?.type === 'taxid' && typeof v === 'number' && /^\d{1,7}$/.test(s)) s = s.padStart(8, '0');
  return s;
}

// 回傳 { sheet, rows: [{ row, code, short_name, ... }], problems }
export function parsePartySheets(sheets) {
  const found = [];
  for (const sh of sheets) {
    let hdr = -1, map = null;
    for (let r = 0; r < Math.min(sh.rows.length, 30) && !map; r++) { map = headerMap(sh.rows[r]); if (map) hdr = r; }
    if (!map) continue;
    // 第一個欄名列上方的文字（校名、報表名稱、列印日期…），之後每頁重複出現時略過
    const preface = new Set(sh.rows.slice(0, hdr).flat().filter((v) => v != null && v !== '').map((v) => key(v)));
    const headerKeys = new Set((sh.rows[hdr] || []).filter((v) => v != null && v !== '').map((v) => key(v)));
    const rows = [];
    for (let r = hdr + 1; r < sh.rows.length; r++) {
      const src = sh.rows[r] || [];
      const texts = src.filter((v) => v != null && String(v).trim() !== '').map((v) => key(v));
      if (!texts.length) continue;
      if (texts.every((t) => preface.has(t) || headerKeys.has(t))) continue; // 每頁重複的表頭
      const x = { row: r + 1 };
      for (const f of FIELDS) x[f.key] = map[f.key] === undefined ? '' : cellText(src[map[f.key]], f);
      if (FIELDS.every((f) => !x[f.key])) continue; // 只有不匯入的欄位有資料（例如頁次）
      rows.push(x);
    }
    found.push({ sheet: sh.name, rows });
  }
  const pick = found.find((f) => f.sheet === DATA_SHEET && f.rows.length) || found.find((f) => f.rows.length);
  if (pick) return { sheet: pick.sheet, rows: pick.rows, problems: [] };
  return { sheet: null, rows: [], problems: [found.length
    ? '檔案裡找到欄名，但下面沒有資料'
    : '找不到「客戶供應商代號」和名稱（簡稱、全稱或公司名稱）欄位。請下載範本填寫，或用原系統匯出的客戶供應商對照表'] };
}

// ---------- 匯入報告 ----------

export function levelText(x) {
  if (x.category === '代號已存在' || x.category === '檔案裡重複') return '略過（重複）';
  return x.level === 'skip' ? '未匯入' : '已匯入，請補正';
}
const STATUS_TEXT = { create: '新增', exists: '略過（新系統已有）', dup: '略過（檔案裡重複）', skip: '未匯入' };

export function partyReportSheets(rep, meta = {}) {
  const issues = rep.issues || []; const rows = rep.rows || [];
  const n = (st) => rows.filter((r) => r.status === st).length;
  const groups = new Map();
  for (const x of issues) {
    const k = `${x.category}|${levelText(x)}`;
    const g = groups.get(k) || { category: x.category, level: levelText(x), n: 0, hint: x.hint };
    g.n++; groups.set(k, g);
  }
  return [
    {
      name: '摘要',
      preface: [
        '客戶供應商匯入　匯入報告',
        meta.school ? `學校：${meta.school}` : null,
        `檔案：${meta.source || '—'}`,
        `狀態：${meta.status || '—'}`,
        `產生時間：${new Date().toLocaleString('zh-TW', { hour12: false })}`,
        `檔案共 ${rows.length} 筆：新增 ${n('create')}、新系統已有略過 ${n('exists')}、檔案裡重複略過 ${n('dup')}、有問題未匯入 ${n('skip')}。`,
        rep.default_kind ? `沒有填類別的一律設為：${KINDS[rep.default_kind] || rep.default_kind}` : null,
        '',
      ].filter((x) => x !== null),
      columns: [{ header: '問題類別', width: 20 }, { header: '處理結果', width: 18 }, { header: '筆數', width: 8, type: 'money' }, { header: '處理建議', width: 90, type: 'wrap' }],
      rows: [...groups.values()].map((g) => [g.category, g.level, g.n, g.hint]),
    },
    {
      name: '問題清單',
      columns: [{ header: '序號', width: 7 }, { header: '處理結果', width: 16 }, { header: '問題類別', width: 16 }, { header: 'Excel 列號', width: 10 },
        { header: '代號', width: 14, type: 'code' }, { header: '名稱', width: 28, type: 'wrap' }, { header: '問題說明', width: 60, type: 'wrap' }, { header: '備註（處理建議）', width: 60, type: 'wrap' }],
      rows: issues.map((x, i) => [i + 1, levelText(x), x.category, x.row || '', x.code || '', x.name || '', x.detail, x.hint]),
    },
    {
      name: '逐列結果',
      columns: [{ header: 'Excel 列號', width: 10 }, { header: '代號', width: 14, type: 'code' }, { header: '名稱', width: 30, type: 'wrap' }, { header: '處理結果', width: 18 }, { header: '說明', width: 60, type: 'wrap' }],
      rows: rows.map((r) => [r.row, r.code, r.name, STATUS_TEXT[r.status] || r.status, r.note]),
    },
  ];
}
