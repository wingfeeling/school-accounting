// 讀取 Excel（.xlsx）檔案：不需要任何外部套件。
// .xlsx 其實是一個 zip 壓縮檔，裡面是 XML。這裡用瀏覽器內建的 DecompressionStream 解壓縮，
// 再把每個工作表轉成「列 × 欄」的二維陣列（字串或數字，空白格為 null）。
// 瀏覽器與 Node 18 以上都能執行（測試會直接拿這支檔案讀範例檔）。

const td = new TextDecoder('utf-8');

function u16(b, o) { return b[o] | (b[o + 1] << 8); }
function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// 解析 zip 的中央目錄，回傳 { 檔名: 讀取函式 }
function readZip(buf) {
  const b = new Uint8Array(buf);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (u32(b, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('這不是 .xlsx 檔案（如果是舊版 .xls，請用 Excel 開啟後「另存新檔」成 .xlsx）');
  const count = u16(b, eocd + 10);
  let p = u32(b, eocd + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    if (u32(b, p) !== 0x02014b50) throw new Error('Excel 檔案損壞，無法讀取');
    const method = u16(b, p + 10);
    const csize = u32(b, p + 20);
    const nlen = u16(b, p + 28), elen = u16(b, p + 30), clen = u16(b, p + 32);
    const local = u32(b, p + 42);
    const name = td.decode(b.subarray(p + 46, p + 46 + nlen));
    files[name] = async () => {
      const start = local + 30 + u16(b, local + 26) + u16(b, local + 28);
      const data = b.subarray(start, start + csize);
      if (method === 0) return data;
      if (method === 8) return inflateRaw(data);
      throw new Error('Excel 檔案使用了不支援的壓縮方式');
    };
    p += 46 + nlen + elen + clen;
  }
  return files;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function unescapeXml(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e] ?? m;
  });
}
// 取出一段 XML 裡所有 <t> 的文字（略過注音 <rPh>）
function texts(xml) {
  const clean = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  for (const m of clean.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g)) out += m[1] ? unescapeXml(m[1]) : '';
  return out;
}
const attr = (s, name) => { const m = s.match(new RegExp(`\\b${name}="([^"]*)"`)); return m ? unescapeXml(m[1]) : null; };
function colIndex(ref) {
  let n = 0;
  for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSheet(xml, shared) {
  const rows = [];
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const r = Number(attr(rm[1], 'r')) || rows.length + 1;
    const cells = [];
    let next = 0;
    for (const cm of (rm[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(cm[1], 'r');
      const ci = ref ? colIndex(ref) : next;
      next = ci + 1;
      const t = attr(cm[1], 't');
      const inner = cm[2] || '';
      const v = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
      let val = null;
      if (t === 's') val = v ? shared[Number(v[1])] ?? null : null;
      else if (t === 'inlineStr') val = texts(inner);
      else if (t === 'str' || t === 'e') val = v ? unescapeXml(v[1]) : null;
      else if (t === 'b') val = v ? (v[1] === '1' ? 'TRUE' : 'FALSE') : null;
      else if (v) { const n = Number(v[1]); val = Number.isFinite(n) ? n : unescapeXml(v[1]); }
      if (val !== null && val !== '') cells[ci] = val;
    }
    rows[r - 1] = Array.from({ length: cells.length }, (_, i) => cells[i] ?? null);
  }
  return Array.from({ length: rows.length }, (_, i) => rows[i] || []);
}

// 回傳 [{ name: 工作表名稱, rows: [[...], ...] }, ...]，依活頁簿裡的順序
export async function readXlsx(arrayBuffer) {
  const zip = readZip(arrayBuffer);
  const text = async (name) => (zip[name] ? td.decode(await zip[name]()) : null);
  const wb = await text('xl/workbook.xml');
  if (!wb) throw new Error('這不是 Excel 活頁簿檔案');
  const shared = [];
  const ss = await text('xl/sharedStrings.xml');
  if (ss) for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) shared.push(m[1] ? texts(m[1]) : '');

  const rels = {};
  const relXml = await text('xl/_rels/workbook.xml.rels');
  if (relXml) for (const m of relXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) rels[attr(m[1], 'Id')] = attr(m[1], 'Target');

  const sheets = [];
  for (const m of wb.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const rid = attr(m[1], 'r:id');
    let target = rels[rid] || '';
    target = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    const xml = await text(target);
    if (xml) sheets.push({ name: attr(m[1], 'name') || target, rows: parseSheet(xml, shared) });
  }
  if (!sheets.length) throw new Error('Excel 檔案裡沒有工作表');
  return sheets;
}
