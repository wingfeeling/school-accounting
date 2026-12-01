// 用 Excel 匯入會計科目（瀏覽器端）：產生範本、讀取填好的檔案、產生匯入報告
// 瀏覽器與 Node 都能執行（測試會直接用這支檔案）。

export const DATA_SHEET = '匯入科目';
const REF_SHEET = '目前的科目表（參考）';
const TYPE_TEXT = { asset: '資產', liability: '負債', equity: '淨值', revenue: '收益', expense: '費用' };
const MAX_TEMPLATE_ROWS = 3000;

export const TEMPLATE_COLUMNS = [
  { key: 'code', header: '科目代碼（必填）', width: 18, type: 'code' },
  { key: 'name', header: '科目名稱（必填）', width: 28, type: 'textfmt' },
  { key: 'parent_code', header: '上層科目代碼', width: 16, type: 'code' },
  { key: 'postable', header: '明細科目（是／否）', width: 18, type: 'textfmt' },
  { key: 'normal', header: '正常餘額（借／貸）', width: 18, type: 'textfmt' },
  { key: 'description', header: '說明', width: 40, type: 'textfmt' },
];

const rocNow = () => { const d = new Date(); return `${d.getFullYear() - 1911}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`; };

// 範本：第一個工作表給管理員填寫，第二個是填寫說明，第三個是新系統目前的科目表（方便對照，不會被匯入）
export function templateSheets(accounts = [], { school = '' } = {}) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const guide = [
    ['科目代碼（必填）', '只能是數字，例如 1102101。新系統已經有的代碼會略過，不會修改原本的科目。', '1102101'],
    ['科目名稱（必填）', '最多 100 個字。', '銀行存款－臺灣銀行'],
    ['上層科目代碼', '可以空白。空白時，系統會自動找「代碼開頭相同、最長」的科目當上層（例如 1102101 放在 1102 底下）。上層可以是新系統已有的科目，也可以是這份檔案裡的另一列。', '1102'],
    ['明細科目（是／否）', '可以空白，空白當作「是」。「是」＝可以直接記帳；「否」＝統制科目，只用來彙總子科目。底下有子科目的科目，一律會建立成統制科目。', '是'],
    ['正常餘額（借／貸）', '可以空白，空白時和上層科目相同。抵銷科目（例如備抵呆帳、累計折舊）才需要填和上層相反的。', '借'],
    ['說明', '可以空白，最多 300 個字。', '活期存款帳戶'],
  ];
  return [
    { name: DATA_SHEET, columns: TEMPLATE_COLUMNS.map(({ header, width, type }) => ({ header, width, type })), rows: [],
      validations: [
        { col: 3, list: ['是', '否'], rows: MAX_TEMPLATE_ROWS },
        { col: 4, list: ['借', '貸'], rows: MAX_TEMPLATE_ROWS },
      ] },
    { name: '填寫說明',
      preface: [
        '會計科目匯入範本　填寫說明',
        school ? `學校：${school}` : null,
        `範本下載日期：${rocNow()}`,
        `1. 請把要新增的科目填在「${DATA_SHEET}」工作表，從第 2 列開始，一列一個科目（最多 ${MAX_TEMPLATE_ROWS.toLocaleString()} 個）。第 1 列的欄位名稱請不要修改。`,
        '2. 上層科目要先存在：可以是新系統已經有的科目，也可以在同一份檔案裡一起填（順序不拘，系統會先建立上層）。',
        '3. 新系統已經有的科目代碼會略過，不會修改；有問題的列也會略過，其他照常建立。略過的原因會整理成報告，可以匯出 Excel。',
        '4. 修正問題後，重新匯入同一個檔案即可：已經建立的科目會自動略過，不會重複。',
        `5. 「${REF_SHEET}」是下載範本當時新系統的科目表，只是方便對照，不會被匯入。`,
        '',
      ].filter((x) => x !== null),
      columns: [{ header: '欄位', width: 22 }, { header: '填寫方式', width: 80, type: 'wrap' }, { header: '範例', width: 24 }],
      rows: guide },
    { name: REF_SHEET,
      columns: [{ header: '代碼', width: 14, type: 'code' }, { header: '名稱', width: 30 }, { header: '上層代碼', width: 12, type: 'code' }, { header: '類別', width: 8 },
        { header: '明細／統制', width: 12 }, { header: '正常餘額', width: 10 }, { header: '狀態', width: 8 }],
      rows: [...accounts].sort((a, b) => (a.code < b.code ? -1 : 1)).map((a) => [a.code, a.name, byId.get(a.parent_id)?.code || '', TYPE_TEXT[a.category] || '',
        a.is_postable ? '明細' : '統制', a.normal_balance === 'credit' ? '貸' : '借', a.is_active ? '啟用' : '停用']) },
  ];
}

// ---------- 讀取填好的檔案 ----------
const clean = (s) => String(s ?? '').replace(/[\s　]/g, '').replace(/[（(][^)）]*[)）]/g, '').replace(/[*＊]/g, '');
const HEADERS = [
  ['parent_code', (t) => /上層|上級|母科目|父科目/.test(t)],
  ['code', (t) => /^(會計)?(科目)?(代碼|代號|編號)$/.test(t)],
  ['name', (t) => /^(會計)?(科目)?名稱$/.test(t)],
  ['postable', (t) => /明細|統制|可記帳/.test(t)],
  ['normal', (t) => /正常餘額|借貸|餘額方向/.test(t)],
  ['description', (t) => /^(說明|備註|描述)$/.test(t)],
];
function findHeader(rows) {
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const map = {};
    (rows[r] || []).forEach((v, i) => {
      const t = clean(v);
      if (!t) return;
      const hit = HEADERS.find(([k, test]) => map[k] === undefined && test(t));
      if (hit) map[hit[0]] = i;
    });
    if (map.code !== undefined && map.name !== undefined) return { row: r, map };
  }
  return null;
}
const cellText = (v) => {
  if (v == null) return '';
  // 超過 15 位的數字 Excel 會存成科學記號（例如 1.2e+21），後端會說明原因
  return String(v).trim();
};

// 回傳 { sheet, rows: [{ row, code, name, parent_code, postable, normal, description }], problems }
export function parseCoaSheets(sheets) {
  const found = [];
  for (const sh of sheets) {
    const hd = findHeader(sh.rows);
    if (!hd) continue;
    const rows = [];
    for (let r = hd.row + 1; r < sh.rows.length; r++) {
      const src = sh.rows[r] || [];
      const x = { row: r + 1 };
      for (const [k] of HEADERS) x[k] = hd.map[k] === undefined ? '' : cellText(src[hd.map[k]]);
      if (!x.code && !x.name && !x.parent_code && !x.postable && !x.normal && !x.description) continue;
      rows.push(x);
    }
    found.push({ sheet: sh.name, rows, ref: sh.name.includes('參考') });
  }
  const pick = found.find((f) => f.sheet === DATA_SHEET && f.rows.length) || found.find((f) => !f.ref && f.rows.length);
  if (pick) return { sheet: pick.sheet, rows: pick.rows, problems: [] };
  return { sheet: null, rows: [], problems: [found.length
    ? `檔案裡沒有要匯入的科目。請把科目填在「${DATA_SHEET}」工作表的第 2 列以後`
    : '找不到「科目代碼」和「科目名稱」這兩個欄位。請先下載範本，把科目填進去再匯入'] };
}

// ---------- 匯入報告 ----------
export function levelText(x) {
  if (x.category === '科目已存在') return '略過（已有這個科目）';
  return x.level === 'skip' ? '未匯入' : '已處理，請留意';
}
const STATUS_TEXT = { create: '新增', exists: '略過（已有這個科目）', skip: '未匯入' };

export function coaReportSheets(rep, meta = {}) {
  const issues = rep.issues || []; const rows = rep.rows || [];
  const c = (st) => rows.filter((r) => r.status === st).length;
  const groups = new Map();
  for (const x of issues) {
    const k = `${x.category}|${levelText(x)}`;
    const g = groups.get(k) || { category: x.category, level: levelText(x), n: 0, hint: x.hint };
    g.n++; groups.set(k, g);
  }
  const preface = [
    '會計科目匯入　問題報告',
    meta.school ? `學校：${meta.school}` : null,
    `檔案：${meta.source || '—'}`,
    `狀態：${meta.status || '—'}`,
    `產生時間：${meta.generatedAt || new Date().toLocaleString('zh-TW', { hour12: false })}`,
    `檔案共 ${rows.length} 列：新增 ${c('create')} 個、已有這個科目略過 ${c('exists')} 個、有問題未匯入 ${c('skip')} 個${meta.autoParents ? `；另外自動補建 ${meta.autoParents} 個上層科目` : ''}。`,
    '每一筆問題的原因和處理建議請看「問題清單」，每一列的處理結果請看「逐列結果」。',
    rep.truncated ? '※ 資料太多，這份報告只保留前面的部分' : null,
    '',
  ].filter((x) => x !== null);
  return [
    { name: '摘要', preface, columns: [{ header: '問題類別', width: 22 }, { header: '處理結果', width: 20 }, { header: '筆數', width: 10, type: 'money' }, { header: '處理建議', width: 90, type: 'wrap' }],
      rows: [...groups.values()].map((g) => [g.category, g.level, g.n, g.hint]) },
    { name: '問題清單',
      columns: [
        { header: '序號', width: 7 }, { header: '處理結果', width: 20 }, { header: '問題類別', width: 18 }, { header: 'Excel 列號', width: 10 },
        { header: '科目代碼', width: 14, type: 'code' }, { header: '科目名稱', width: 26, type: 'wrap' }, { header: '問題說明', width: 60, type: 'wrap' }, { header: '備註（處理建議）', width: 60, type: 'wrap' },
      ],
      rows: issues.map((x, i) => [i + 1, levelText(x), x.category, x.row || '', x.code, x.name, x.detail, x.hint]) },
    { name: '逐列結果',
      columns: [
        { header: 'Excel 列號', width: 10 }, { header: '科目代碼', width: 14, type: 'code' }, { header: '科目名稱', width: 26, type: 'wrap' }, { header: '處理結果', width: 20 },
        { header: '上層科目', width: 12, type: 'code' }, { header: '明細／統制', width: 11 }, { header: '正常餘額', width: 9 }, { header: '說明', width: 60, type: 'wrap' },
      ],
      rows: rows.map((r) => [r.row, r.code, r.name, STATUS_TEXT[r.status] || r.status, r.parent_code || '', r.status === 'create' ? (r.postable ? '明細' : '統制') : '',
        r.status === 'create' ? (r.normal_balance === 'credit' ? '貸' : '借') : '', r.note]) },
  ];
}
