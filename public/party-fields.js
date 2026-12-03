// 客戶供應商對照表的欄位定義（前端畫面、Excel 範本、後端檢查共用同一份）
// 瀏覽器、Node（測試）和 Worker 都能載入這支檔案。

export const KINDS = {
  customer: '客戶',
  vendor: '供應商',
  both: '客戶兼供應商',
  other: '其他（員工、學生、個人）',
};

// 開立方式（選填，可以自己打其他文字）
export const INVOICE_METHODS = ['三聯式發票', '二聯式發票', '電子發票', '收銀機發票', '收據', '免用統一發票', '其他'];

// key：資料庫欄位；label：畫面與 Excel 欄名；max：最多幾個字；type：text／kind／zip／taxid／email／num
export const FIELDS = [
  { key: 'code', label: '客戶供應商代號', max: 30, required: true, group: 'basic' },
  { key: 'kind', label: '客戶供應商類別', type: 'kind', group: 'basic' },
  { key: 'short_name', label: '客戶供應商簡稱', max: 40, required: true, group: 'basic' },
  { key: 'full_name', label: '客戶供應商全稱', max: 120, group: 'basic' },
  { key: 'bill_to', label: '請款客戶', max: 30, group: 'basic', hint: '填另一個客戶供應商的代號（例如分公司向總公司請款）；空白表示向自己請款' },
  { key: 'industry', label: '行業別', max: 40, group: 'basic' },
  { key: 'invoice_method', label: '開立方式', max: 20, group: 'basic', hint: '發票或收據的開立方式' },
  { key: 'their_ref', label: '對方廠商編號', max: 30, group: 'basic', hint: '對方給學校的客戶編號' },
  { key: 'tax_id', label: '統一編號', type: 'taxid', max: 8, group: 'basic' },
  { key: 'tax_reg_no', label: '稅籍編號', max: 20, group: 'basic' },
  { key: 'owner', label: '負責人', max: 40, group: 'basic' },
  { key: 'email', label: 'EMAIL', type: 'email', max: 120, group: 'contact' },
  { key: 'contact', label: '聯絡人', max: 40, group: 'contact' },
  { key: 'title', label: '職稱', max: 40, group: 'contact' },
  { key: 'phone', label: '電話(聯絡地址)', max: 30, group: 'contact' },
  { key: 'mobile', label: '行動電話', max: 30, group: 'contact' },
  { key: 'fax', label: '傳真', max: 30, group: 'contact' },
  { key: 'pager', label: '傳呼機號碼', max: 30, group: 'contact' },
  { key: 'contact_zip', label: '聯絡地址郵遞區號', type: 'zip', max: 6, group: 'addr' },
  { key: 'contact_addr', label: '聯絡地址', max: 200, group: 'addr' },
  { key: 'lng', label: '聯絡地址經度', type: 'num', min: -180, max: 180, group: 'addr' },
  { key: 'lat', label: '聯絡地址緯度', type: 'num', min: -90, max: 90, group: 'addr' },
  { key: 'ship_zip', label: '送貨地址郵遞區號', type: 'zip', max: 6, group: 'addr' },
  { key: 'ship_addr', label: '送貨地址', max: 200, group: 'addr' },
  { key: 'ship_phone', label: '電話(送貨地址)', max: 30, group: 'addr' },
  { key: 'invoice_zip', label: '發票地址郵遞區號', type: 'zip', max: 6, group: 'addr' },
  { key: 'invoice_addr', label: '發票地址', max: 200, group: 'addr' },
  { key: 'invoice_phone', label: '電話(發票地址)', max: 30, group: 'addr' },
  { key: 'note', label: '備註', max: 300, group: 'other' },
];
export const FIELD_KEYS = FIELDS.map((f) => f.key);
// 資料庫裡除了 code 以外可以修改的欄位
export const EDIT_KEYS = FIELD_KEYS.filter((k) => k !== 'code');

// 代號：英數字和 - _ . /，第一個字是英數字。代號建立後不能改（傳票是用它記錄的）
export const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9\-_./]{0,29}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 全形數字、英文、符號轉成半形，前後空白去掉
export function norm(v) {
  return String(v ?? '').replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/　/g, ' ').trim();
}

// 類別：接受中文名稱或代碼，空白回傳 null
export function parseKind(v) {
  const t = norm(v).toLowerCase().replace(/\s/g, '');
  if (!t) return null;
  if (KINDS[t]) return t;
  if (/兼|及|和|兩者|客供|both/.test(t)) return 'both';
  if (/^(客戶|顧客|customer)$/.test(t)) return 'customer';
  if (/^(供應商|廠商|供商|vendor|supplier)$/.test(t)) return 'vendor';
  if (/其他|員工|學生|個人|教職|other/.test(t)) return 'other';
  return undefined; // 看不懂
}

// 統一編號檢查碼（財政部 2023 年起的新規則：加權和能被 5 整除；舊規則被 10 整除也會通過）
export function taxIdChecksumOk(id) {
  if (!/^\d{8}$/.test(id)) return false;
  const w = [1, 2, 1, 2, 1, 2, 4, 1];
  let sum = 0;
  for (let i = 0; i < 8; i++) { const p = Number(id[i]) * w[i]; sum += Math.floor(p / 10) + (p % 10); }
  return sum % 5 === 0 || (id[6] === '7' && (sum + 1) % 5 === 0);
}

// 檢查一筆客戶供應商資料。回傳 { value, errors: [[key, 說明]], warnings: [[key, 說明]] }
// errors 是「這個欄位不能用」（手動輸入時擋下；匯入時清空這個欄位並列入報告），warnings 只是提醒
export function checkParty(raw) {
  const value = {}; const errors = []; const warnings = [];
  for (const f of FIELDS) {
    // 代號、統編、郵遞區號、EMAIL、數字：全形轉半形；名稱、地址等文字保留原樣（只去掉前後空白）
    const half = f.key === 'code' || ['kind', 'num', 'zip', 'email', 'taxid'].includes(f.type);
    let v = half ? norm(raw?.[f.key]) : String(raw?.[f.key] ?? '').replace(/[\u0000-\u001f]/g, ' ').trim();
    if (f.key === 'code' || f.type === 'taxid' || f.type === 'zip') v = v.replace(/\s/g, '');
    if (f.type === 'kind') {
      const k = parseKind(v);
      if (k === undefined) { errors.push([f.key, `${f.label}「${v}」看不懂，只能填：${Object.values(KINDS).map((x) => x.replace(/（.*/, '')).join('、')}`]); value.kind = null; } else value.kind = k;
      continue;
    }
    if (f.type === 'num') {
      if (v === '') { value[f.key] = null; continue; }
      const n = Number(v);
      if (!Number.isFinite(n) || n < f.min || n > f.max) { errors.push([f.key, `${f.label}「${v}」必須是 ${f.min} 到 ${f.max} 之間的數字`]); value[f.key] = null; } else value[f.key] = n;
      continue;
    }
    if (v.length > f.max) { errors.push([f.key, `${f.label}超過 ${f.max} 個字`]); value[f.key] = f.required ? v : null; continue; }
    if (v && f.type === 'zip' && !/^\d{3,6}$/.test(v)) { errors.push([f.key, `${f.label}「${v}」只能是 3～6 位數字`]); value[f.key] = null; continue; }
    if (v && f.type === 'email' && !EMAIL_RE.test(v)) { errors.push([f.key, `EMAIL「${v}」格式不正確`]); value[f.key] = null; continue; }
    if (v && f.type === 'taxid') {
      if (!/^\d{8}$/.test(v)) { errors.push([f.key, `統一編號「${v}」必須是 8 位數字`]); value[f.key] = null; continue; }
      if (!taxIdChecksumOk(v)) warnings.push([f.key, `統一編號 ${v} 的檢查碼不正確，可能打錯了`]);
    }
    value[f.key] = v || null;
  }
  if (value.code && !CODE_RE.test(value.code)) errors.push(['code', `代號「${value.code}」只能用英文字母、數字和 - _ . /，最多 30 個字`]);
  if (!value.short_name && value.full_name) value.short_name = value.full_name.slice(0, 40);
  if (!value.full_name && value.short_name) value.full_name = value.short_name;
  return { value, errors, warnings };
}
