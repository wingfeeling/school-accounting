// 解析「原會計系統匯出的總分類帳」Excel
//
// 原系統的匯出格式是列印版面：每一頁都重複校名、標題、列印日期、頁次和欄位標題；
// 同一個科目可能跨好幾頁，每頁開頭再出現一次「會計項目:」；欄位標題的位置也不一定對得上資料。
// 所以這裡不依賴欄位標題的文字位置判斷「種類」和「摘要」，而是：
//   1. 從標題列找出「日期、傳票號碼、借方金額、貸方金額、借貸、餘額」這幾個固定欄位；
//   2. 「傳票號碼」和「借方金額」之間的格子，1～2 位數字當作傳票種類，其餘文字當作摘要；
//   3. 每一筆都用原系統印出來的「餘額」驗算，確認沒有漏讀或讀錯。
//
// 解析完再依傳票號碼，把散在各科目的分錄組回一張張完整的傳票。

const S = (v) => (v == null ? '' : String(v).trim());
const squash = (s) => s.replace(/\s+/g, '');

function num(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v;
  let s = squash(String(v)).replace(/,/g, '');
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (s === '') return 0;
  const n = Number(s);
  return Number.isFinite(n) ? (neg ? -n : n) : NaN;
}

const pad = (n) => String(n).padStart(2, '0');
function validYmd(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d && y >= 1990 && y <= 2100;
}
// 「0115/07/31」「115/7/31」「115.07.31」（民國）或「2026/07/31」（西元）或 Excel 日期序號 → 2026-07-31
export function parseDate(v) {
  if (typeof v === 'number') {
    if (v < 20000 || v > 80000) return null;
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const m = squash(S(v)).match(/^(\d{2,4})[/.\-年](\d{1,2})[/.\-月](\d{1,2})日?$/);
  if (!m) return null;
  let y = Number(m[1]);
  if (y < 1000) y += 1911;
  const mo = Number(m[2]), d = Number(m[3]);
  return validYmd(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
}
export const rocDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${y - 1911}/${pad(m)}/${pad(d)}`; };
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

const OPENING_RE = /^(上期結餘|上期餘額|期初餘額|上年度結轉|前期結轉|上期結轉|承上期)/;
const TOTAL_RE = /^(月計|累計|本月合計|本月小計|合計|小計|總計|本頁合計|承前頁|過次頁|承上頁)/;
const ACCOUNT_RE = /^(?:會計)?(?:項目|科目)(?:代號|代碼|編號)?\s*[:：]\s*(\d+)\s*(.*)$/;
const PERIOD_RE = /(?:資料日期|日期區間|期間)\s*[:：]?\s*(\S+?)\s*[~～至]\s*(\S+)/;
const CLOSING_MEMO = '結轉下期';

function findHeader(cells) {
  const sq = cells.map(squash);
  const at = (pred) => sq.findIndex(pred);
  const debit = at((s) => s === '借方金額' || s === '借方');
  const credit = at((s) => s === '貸方金額' || s === '貸方');
  if (debit < 0 || credit < 0) return null;
  const date = at((s) => s === '日期' || s === '傳票日期');
  const no = at((s) => s.includes('傳票號碼') || s === '傳票編號' || s === '傳票號');
  const dir = at((s) => s === '借貸' || s === '借/貸' || s === '借或貸');
  const bal = at((s, i) => i > credit && s.includes('餘額'));
  if (date < 0 || no < 0) return null;
  return { date, no, debit, credit, dir, bal };
}

const signed = (amount, dir) => (squash(S(dir)) === '貸' ? -amount : amount);

// sheets: [{ name, rows: [[cell, ...], ...] }]
export function parseLedger(sheets) {
  const accounts = new Map();
  const problems = []; // 會擋下匯入的問題
  const notes = []; // 提醒，不擋
  let period = null;
  let cur = null;
  let cols = null;
  let sawHeader = false;

  for (const sheet of sheets) {
    cols = null; cur = null;
    sheet.rows.forEach((row, ri) => {
      const where = `${sheet.name} 第 ${ri + 1} 列`;
      const cells = (row || []).map(S);
      const joined = cells.filter(Boolean).join(' ');
      if (!joined) return;

      const hdr = findHeader(cells);
      if (hdr) { cols = hdr; sawHeader = true; return; }

      const pm = joined.match(PERIOD_RE);
      if (pm && !period) {
        const from = parseDate(pm[1]), to = parseDate(pm[2]);
        if (from && to) period = { from, to };
        return;
      }

      const am = joined.match(ACCOUNT_RE);
      if (am) {
        const code = am[1];
        const name = am[2].replace(/\s+/g, ' ').trim();
        cur = accounts.get(code);
        if (!cur) {
          cur = { code, name, opening: null, lines: [], running: 0, mismatches: [], cum: null, lastBalance: null };
          accounts.set(code, cur);
        } else if (!cur.name && name) cur.name = name;
        return;
      }
      if (!cols || !cur) return;

      const first = squash(cells[0] || '');
      const raw = (i) => (i >= 0 ? row[i] : null);
      if (OPENING_RE.test(first)) {
        const bal = num(raw(cols.bal));
        const val = signed(Number.isNaN(bal) ? 0 : bal, raw(cols.dir));
        if (cur.opening === null && !cur.lines.length) { cur.opening = val; cur.running = val; cur.lastBalance = val; }
        return;
      }
      if (TOTAL_RE.test(first)) {
        if (first.startsWith('累計')) cur.cum = { debit: num(raw(cols.debit)), credit: num(raw(cols.credit)), where };
        return;
      }

      const date = parseDate(raw(cols.date));
      const debit = num(raw(cols.debit));
      const credit = num(raw(cols.credit));
      if (!date) {
        if ((debit || credit) && !Number.isNaN(debit + credit)) problems.push(`${where}：有金額但讀不到日期，請確認這一列`);
        return;
      }
      if (Number.isNaN(debit) || Number.isNaN(credit)) { problems.push(`${where}：金額看不懂`); return; }
      if (!Number.isInteger(debit) || !Number.isInteger(credit)) { problems.push(`${where}：金額有小數，系統只能記到元`); return; }

      let type = null; const memo = [];
      const lo = Math.min(cols.no, cols.debit), hi = Math.max(cols.no, cols.debit);
      for (let i = lo + 1; i < hi; i++) {
        if (i === cols.date) continue;
        const c = S(row[i]);
        if (!c) continue;
        if (type === null && /^\d{1,2}$/.test(c)) type = c;
        else memo.push(c.replace(/\r?\n/g, ''));
      }
      const line = {
        date, no: squash(S(raw(cols.no))), type: type ?? '', memo: memo.join(' ').trim(),
        debit: debit < 0 ? 0 : debit, credit: credit < 0 ? 0 : credit, where,
      };
      // 負數金額：視為另一邊
      if (debit < 0) line.credit += -debit;
      if (credit < 0) line.debit += -credit;
      cur.running += line.debit - line.credit;
      if (cols.bal >= 0 && S(raw(cols.bal)) !== '') {
        const given = signed(num(raw(cols.bal)), raw(cols.dir));
        if (!Number.isNaN(given)) {
          if (given !== cur.running) {
            cur.mismatches.push({ where, expected: cur.running, given });
            cur.running = given; // 以原系統印出的餘額為準，避免一個錯誤影響後面每一筆
          }
          cur.lastBalance = given;
        }
      }
      if (line.debit || line.credit) cur.lines.push(line);
    });
  }

  if (!sawHeader) problems.push('找不到欄位標題列（需要有「日期」「傳票號碼」「借方金額」「貸方金額」）。請確認這是原系統匯出的總分類帳');
  else if (!accounts.size) problems.push('找不到任何「會計項目:」，請確認這是總分類帳');
  return buildPlan([...accounts.values()], period, problems, notes);
}

function buildPlan(accounts, period, problems, notes) {
  accounts.sort((a, b) => (a.code < b.code ? -1 : 1));
  const codes = accounts.map((a) => a.code);

  // 原系統若同時印出統制科目和它的子科目，統制科目的明細就是子科目的加總，不能重複匯入
  for (const a of accounts) {
    const kids = accounts.filter((b) => b.code !== a.code && b.code.startsWith(a.code));
    if (!kids.length) continue;
    a.isParent = true;
    if (!a.lines.length) continue;
    const net = (lines) => { const m = new Map(); for (const l of lines) m.set(l.no, (m.get(l.no) || 0) + l.debit - l.credit); return m; };
    const leaves = kids.filter((k) => !accounts.some((x) => x !== k && x.code.startsWith(k.code)));
    const mine = net(a.lines); const theirs = net(leaves.flatMap((k) => k.lines));
    const same = [...new Set([...mine.keys(), ...theirs.keys()])].every((k) => (mine.get(k) || 0) === (theirs.get(k) || 0));
    if (same) { a.summary = true; notes.push(`${a.code} ${a.name} 是統制科目，明細和底下子科目重複，只匯入子科目的明細`); }
    else problems.push(`${a.code} ${a.name} 底下有子科目，但它自己也有直接記帳的分錄。新系統的統制科目不能記帳，請在原系統把這些分錄移到子科目後重新匯出`);
  }

  // 每個科目的驗算
  let mismatchCount = 0;
  for (const a of accounts) {
    a.opening ??= 0;
    a.debit = a.lines.reduce((t, l) => t + l.debit, 0);
    a.credit = a.lines.reduce((t, l) => t + l.credit, 0);
    a.fileClosing = a.lastBalance ?? a.opening + a.debit - a.credit;
    mismatchCount += a.mismatches.length;
    if (a.cum && (a.cum.debit !== a.debit || a.cum.credit !== a.credit)) {
      notes.push(`${a.code} ${a.name}：讀到的借貸合計（${a.debit.toLocaleString()}／${a.credit.toLocaleString()}）和原系統的「累計」（${a.cum.debit.toLocaleString()}／${a.cum.credit.toLocaleString()}）不同，可能漏了幾列，請確認檔案是否完整`);
    }
  }
  if (mismatchCount) {
    const first = accounts.flatMap((a) => a.mismatches.map((m) => ({ ...m, a })))[0];
    problems.push(`有 ${mismatchCount} 筆分錄的餘額和原系統印出的不一致，表示有資料沒讀到或讀錯（第一筆在 ${first.where}，${first.a.code} ${first.a.name}：算出 ${first.expected.toLocaleString()}，原系統是 ${first.given.toLocaleString()}）`);
  }

  // 依傳票號碼組回傳票
  const byNo = new Map();
  const noNumber = [];
  for (const a of accounts) {
    if (a.summary) continue;
    for (const l of a.lines) {
      if (!l.no) { noNumber.push(`${l.where}（${a.code}）`); continue; }
      let v = byNo.get(l.no);
      if (!v) { v = { no: l.no, dates: new Set(), lines: [] }; byNo.set(l.no, v); }
      v.dates.add(l.date);
      v.lines.push({ ...l, code: a.code });
    }
  }
  if (noNumber.length) problems.push(`有 ${noNumber.length} 筆分錄沒有傳票號碼，無法組成傳票（例如 ${noNumber.slice(0, 3).join('、')}）`);

  const vouchers = [];
  for (const v of byNo.values()) {
    // 同一個號碼出現在不同日期：分成不同傳票
    for (const date of [...v.dates].sort()) {
      const lines = v.lines.filter((l) => l.date === date);
      const number = v.dates.size > 1 ? `${v.no}-${date.replace(/-/g, '')}` : v.no;
      const types = {};
      for (const l of lines) types[l.type] = (types[l.type] || 0) + 1;
      const typeCode = Object.entries(types).sort((x, y) => y[1] - x[1])[0][0];
      const debit = lines.reduce((t, l) => t + l.debit, 0);
      const credit = lines.reduce((t, l) => t + l.credit, 0);
      const ordered = [...lines.filter((l) => l.debit), ...lines.filter((l) => !l.debit)];
      const description = (ordered.find((l) => l.memo)?.memo || `原系統傳票 ${v.no}`).slice(0, 300);
      vouchers.push({
        number, original_no: v.no, date, typeCode, debit, credit, description,
        closing: lines.every((l) => l.memo.includes(CLOSING_MEMO)),
        lines: ordered.map((l) => ({ code: l.code, debit: l.debit, credit: l.credit, memo: l.memo.slice(0, 200) })),
      });
    }
  }
  vouchers.sort((a, b) => (a.date === b.date ? (a.number < b.number ? -1 : 1) : a.date < b.date ? -1 : 1));

  const dates = vouchers.map((v) => v.date);
  if (!period && dates.length) period = { from: dates[0], to: dates.at(-1), guessed: true };
  if (period && dates.some((d) => d < period.from || d > period.to)) notes.push('有傳票日期超出檔案標示的資料期間，請確認');

  const typeCodes = {};
  for (const v of vouchers) {
    const t = (typeCodes[v.typeCode] ||= { code: v.typeCode, count: 0, closing: 0, example: v });
    t.count++; if (v.closing) t.closing++;
  }

  const openingDebit = accounts.filter((a) => !a.summary && a.opening > 0).reduce((t, a) => t + a.opening, 0);
  const openingCredit = accounts.filter((a) => !a.summary && a.opening < 0).reduce((t, a) => t - a.opening, 0);

  return {
    period,
    opening_date: period ? addDays(period.from, -1) : null,
    accounts: accounts.map((a) => ({
      code: a.code, name: a.name, opening: a.opening, debit: a.debit, credit: a.credit, file_closing: a.fileClosing,
      line_count: a.lines.length, summary: !!a.summary, is_parent: !!a.isParent, mismatches: a.mismatches.length,
    })),
    vouchers, typeCodes: Object.values(typeCodes).sort((a, b) => (a.code < b.code ? -1 : 1)),
    opening: { debit: openingDebit, credit: openingCredit },
    problems, notes, codes,
  };
}

// 依使用者的選項整理出要匯入的內容與檢查結果
export function finalize(plan, { skipClosing = true, typeMap = {} } = {}) {
  const used = plan.vouchers.filter((v) => !(skipClosing && v.closing));
  const unbalanced = used.filter((v) => v.debit !== v.credit || v.debit === 0 || v.lines.length < 2);
  const net = new Map();
  for (const v of used) for (const l of v.lines) net.set(l.code, (net.get(l.code) || 0) + l.debit - l.credit);
  const expected = plan.accounts.filter((a) => !a.summary).map((a) => ({ code: a.code, closing: a.opening + (net.get(a.code) || 0) }));
  const mapType = (code) => typeMap[code] || (code === '1' ? 'receipt' : code === '2' ? 'payment' : 'transfer');
  return {
    vouchers: used.map((v) => ({ ...v, voucher_type: mapType(v.typeCode) })),
    skipped: plan.vouchers.length - used.length,
    unbalanced,
    lineCount: used.reduce((t, v) => t + v.lines.length, 0),
    openingBalanced: plan.opening.debit === plan.opening.credit,
    expected,
  };
}
