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
//
// 有問題的地方不會擋下整個檔案：
//   problems：整份檔案都讀不了（找不到欄位標題、找不到科目）
//   issues  ：個別的問題（某一列讀不到、某張傳票不平衡…），能匯入的照常匯入，這些整理成問題報告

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
  const problems = []; // 整份檔案讀不了
  const issues = []; // 個別問題，列在問題報告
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
      const drop = (detail, hint) => issues.push(issue({
        category: '分錄讀不到', code: cur.code, name: cur.name, number: squash(S(raw(cols.no))), date: date || S(raw(cols.date)),
        debit: Number.isInteger(debit) && debit > 0 ? debit : 0, credit: Number.isInteger(credit) && credit > 0 ? credit : 0,
        where, detail, hint, line: true, rawDebit: S(raw(cols.debit)), rawCredit: S(raw(cols.credit)),
      }));
      if (!date) {
        if ((debit || credit) && !Number.isNaN(debit + credit)) drop(`有金額但讀不到日期（原檔內容：「${S(raw(cols.date)) || '空白'}」）`, '請在原系統確認這一列的日期後重新匯出；或在新系統手動補登這筆分錄。同一張傳票的其他分錄會因為少了這一筆而借貸不平衡，一併列在報告裡');
        return;
      }
      if (Number.isNaN(debit) || Number.isNaN(credit)) { drop(`金額看不懂（借方「${S(raw(cols.debit))}」、貸方「${S(raw(cols.credit))}」）`, '請在原系統確認這一列的金額後重新匯出；或在新系統手動補登這筆分錄'); return; }
      if (!Number.isInteger(debit) || !Number.isInteger(credit)) { drop(`金額有小數（借方 ${debit}、貸方 ${credit}），新系統只能記到元`, '請在原系統把金額調整成整數元後重新匯出；或在新系統手動補登這筆分錄'); return; }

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
  return buildPlan([...accounts.values()], period, problems, notes, issues);
}

const issue = (o) => ({ level: 'skip', category: '', code: '', name: '', number: '', date: '', debit: 0, credit: 0, where: '', detail: '', hint: '', ...o });

function buildPlan(accounts, period, problems, notes, issues) {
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
    // 不同的話：新系統的統制科目不能記帳，用到它的傳票會在科目對照時列為問題、略過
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
      issues.push(issue({ level: 'warn', category: '累計金額不符', code: a.code, name: a.name, where: a.cum.where, debit: a.debit, credit: a.credit,
        detail: `讀到的借貸合計（${a.debit.toLocaleString()}／${a.credit.toLocaleString()}）和原系統印出的「累計」（${a.cum.debit.toLocaleString()}／${a.cum.credit.toLocaleString()}）不同，可能漏了幾列`,
        hint: '請對照原系統這個科目的明細，確認檔案是否完整；漏掉的分錄可以在新系統手動補登' }));
    }
    for (const m of a.mismatches) {
      issues.push(issue({ level: 'warn', category: '餘額驗算不符', code: a.code, name: a.name, where: m.where,
        detail: `逐筆計算的餘額是 ${m.expected.toLocaleString()}，原系統印出的是 ${m.given.toLocaleString()}（相差 ${Math.abs(m.given - m.expected).toLocaleString()}），表示這一列或前面幾列有資料沒讀到或讀錯`,
        hint: '請對照原系統這一列前後的分錄。如果有分錄漏讀，它所屬的傳票通常會借貸不平衡而一併列在報告裡；匯入後請核對這個科目的餘額' }));
    }
  }
  if (mismatchCount) notes.push(`有 ${mismatchCount} 筆分錄的餘額和原系統印出的不一致，詳見問題報告`);

  // 依傳票號碼組回傳票
  const byNo = new Map();
  const noNumber = [];
  for (const a of accounts) {
    if (a.summary) continue;
    for (const l of a.lines) {
      if (!l.no) { noNumber.push({ l, a }); continue; }
      let v = byNo.get(l.no);
      if (!v) { v = { no: l.no, dates: new Set(), lines: [] }; byNo.set(l.no, v); }
      v.dates.add(l.date);
      v.lines.push({ ...l, code: a.code });
    }
  }
  for (const x of noNumber) {
    issues.push(issue({ category: '分錄沒有傳票號碼', code: x.a.code, name: x.a.name, date: x.l.date, debit: x.l.debit, credit: x.l.credit, where: x.l.where,
      detail: `沒有傳票號碼，無法和其他科目的分錄組成傳票${x.l.memo ? `（摘要：${x.l.memo}）` : ''}`,
      hint: '請在原系統確認這筆分錄的傳票號碼後重新匯出；或在新系統手動補登這張傳票', line: true, memo: x.l.memo }));
  }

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
        lines: ordered.map((l) => ({ code: l.code, debit: l.debit, credit: l.credit, memo: l.memo.slice(0, 200), where: l.where })),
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
    problems, notes, issues, codes,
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

// ---------- 能匯入的部分 ／ 問題報告 ----------
// 依科目對照結果（後端 plan）把傳票分成「可以匯入」和「不能匯入」，不能匯入的每一張都寫清楚原因和處理建議。
const LEVEL_TEXT = { skip: '未匯入', warn: '已匯入，請核對' };
export const CATEGORY_ORDER = ['科目建立不了', '科目不能直接記帳', '期初餘額無法開帳', '期初開帳傳票未建立', '傳票用到有問題的科目', '傳票借貸不平衡', '傳票未匯入', '分錄讀不到', '分錄沒有傳票號碼', '餘額驗算不符', '累計金額不符'];

function accountHint(msg) {
  if (/找不到上層科目/.test(msg)) return '請先在新系統「會計科目」建立上層科目（代碼開頭相同的科目），再重新匯入同一個檔案；已匯入的傳票會自動略過，不會重複';
  if (/已經有傳票使用/.test(msg)) return '新系統的這個上層科目已經有傳票，不能再開子科目。請在新系統另外建立適當的科目，或在原系統把分錄改記到上層科目後重新匯出';
  if (/上層科目.*已停用/.test(msg)) return '請先到「會計科目」啟用上層科目，再重新匯入同一個檔案';
  if (/建立不了，所以/.test(msg)) return '先解決上層科目的問題，這個科目就能一起建立';
  if (/直接記帳的分錄/.test(msg)) return '請在原系統把上層科目的分錄移到子科目後重新匯出';
  if (/已停用/.test(msg)) return '請先到「會計科目」啟用這個科目，再重新匯入同一個檔案';
  if (/統制科目/.test(msg)) return '新系統的統制科目不能記帳。請在原系統把分錄改記到明細科目後重新匯出，或在新系統手動補登';
  return '請修正後重新匯入同一個檔案（已匯入的傳票會自動略過），或在新系統手動補登';
}

export function classify(parsed, fin, plan, duplicates = []) {
  const dup = new Set(duplicates);
  const itemBy = new Map(plan.items.map((x) => [x.code, x]));
  const accBy = new Map(parsed.accounts.map((a) => [a.code, a]));
  const nameOf = (c) => accBy.get(c)?.name || itemBy.get(c)?.file_name || '';
  const accProblem = (code) => {
    const it = itemBy.get(code);
    if (!it) return { kind: 'create', text: '科目不在科目清單裡' };
    if (it.error) return { kind: 'create', text: `科目建立不了：${it.error}`, msg: it.error };
    if (it.post_error) return { kind: 'post', text: it.post_error, msg: it.post_error };
    return null;
  };
  const issues = parsed.issues.map((x) => ({ ...x }));
  const lines = [];
  const droppedByNo = new Map();
  for (const x of parsed.issues) {
    if (!x.line) continue;
    lines.push({ number: x.number, date: x.date, code: x.code, name: x.name, memo: x.memo || '', debit: x.debit, credit: x.credit, where: x.where, reason: `${x.category}：${x.detail}` });
    if (x.number) (droppedByNo.get(x.number) || droppedByNo.set(x.number, []).get(x.number)).push(x);
  }

  const importable = []; const skipped = [];
  const affected = new Map(); // 科目 → 受影響的傳票張數
  for (const v of fin.vouchers) {
    if (dup.has(v.number)) continue;
    const badCodes = [...new Set(v.lines.map((l) => l.code))].filter((c) => accProblem(c));
    const unbal = v.debit !== v.credit || v.debit === 0 || v.lines.length < 2;
    if (!badCodes.length && !unbal) { importable.push(v); continue; }
    const reasons = []; let hint;
    for (const c of badCodes) { reasons.push(`科目 ${c} ${nameOf(c)}：${accProblem(c).text}`); affected.set(c, (affected.get(c) || 0) + 1); }
    const dropped = droppedByNo.get(v.original_no) || [];
    if (unbal) {
      const diff = Math.abs(v.debit - v.credit);
      reasons.push(v.lines.length < 2 && !diff ? '只有一筆分錄，組不成傳票' : `借貸不平衡：借方 ${v.debit.toLocaleString()}、貸方 ${v.credit.toLocaleString()}，相差 ${diff.toLocaleString()} 元`
        + (dropped.length ? `；其中有 ${dropped.length} 筆分錄讀不到（${dropped.map((d) => d.where).join('、')}）` : ''));
    }
    if (badCodes.length) {
      const p = accProblem(badCodes[0]);
      hint = accountHint(p.msg || p.text);
    } else if (dropped.length) hint = '修正讀不到的分錄後重新匯入同一個檔案（已匯入的傳票會自動略過），或在新系統手動補登這張傳票';
    else hint = '同一張傳票另一邊的分錄可能在沒有匯出的科目裡。請確認匯出的是「全部科目」的總分類帳後重新匯入同一個檔案；或在新系統手動補登這張傳票';
    const reason = reasons.join('；');
    skipped.push({ voucher: v, reason });
    issues.push(issue({ category: badCodes.length ? '傳票用到有問題的科目' : '傳票借貸不平衡', number: v.number, date: v.date, debit: v.debit, credit: v.credit,
      code: badCodes.join('、') || [...new Set(v.lines.map((l) => l.code))].join('、'),
      name: (badCodes.length ? badCodes : []).map(nameOf).join('、'), where: v.lines[0]?.where || '',
      detail: `${reason}。摘要：${v.description}`, hint }));
    for (const l of v.lines) lines.push({ number: v.number, date: v.date, code: l.code, name: nameOf(l.code), memo: l.memo, debit: l.debit, credit: l.credit, where: l.where || '', reason });
  }

  // 科目本身的問題
  for (const it of plan.items) {
    const msg = it.error || (it.post_error && (it.has_lines || accBy.get(it.code)?.opening) ? it.post_error : null);
    if (!msg) continue;
    const n = affected.get(it.code) || 0;
    issues.push(issue({ category: it.error ? '科目建立不了' : '科目不能直接記帳', code: it.code, name: it.file_name,
      detail: msg + (n ? `（影響 ${n.toLocaleString()} 張傳票，見本報告「傳票用到有問題的科目」）` : ''), hint: accountHint(msg) }));
  }

  // 期初開帳（預估；確認匯入時會再扣掉新系統已有的餘額，以實際結果為準）
  let openSum = 0; let openBad = 0;
  for (const a of parsed.accounts) {
    if (a.summary || !a.opening) continue;
    const p = accProblem(a.code);
    if (!p) { openSum += a.opening; continue; }
    openBad++;
    issues.push(issue({ category: '期初餘額無法開帳', code: a.code, name: a.name, source: 'opening', date: parsed.opening_date || '',
      debit: a.opening > 0 ? a.opening : 0, credit: a.opening < 0 ? -a.opening : 0, detail: p.text, hint: '修正這個科目後，重新匯入同一個檔案，系統會自動補開帳' }));
  }
  const openingOk = openSum === 0;
  if (!openingOk) {
    const why = [];
    if (!fin.openingBalanced) why.push(`原系統的上期結餘本身借貸不平衡（借方 ${parsed.opening.debit.toLocaleString()}、貸方 ${parsed.opening.credit.toLocaleString()}），可能只匯出了部分科目`);
    if (openBad) why.push(`有 ${openBad} 個科目的期初餘額不能開帳（見本報告「期初餘額無法開帳」）`);
    issues.push(issue({ category: '期初開帳傳票未建立', source: 'opening', date: parsed.opening_date || '',
      detail: `可以開帳的科目借貸相差 ${Math.abs(openSum).toLocaleString()} 元，借貸不平衡的傳票不能過帳，所以整張期初開帳傳票都不會建立。原因：${why.join('；')}`,
      hint: '其他傳票會照常匯入。修正上述問題後，重新匯入同一個檔案，系統會自動補建期初開帳傳票（已匯入的傳票會略過，不會重複）' }));
  }

  sortIssues(issues);
  lines.sort((a, b) => (a.date === b.date ? (a.number < b.number ? -1 : a.number > b.number ? 1 : 0) : a.date < b.date ? -1 : 1));
  return {
    importable, skipped, issues, lines, openingOk,
    importLines: importable.reduce((t, v) => t + v.lines.length, 0),
    skipCount: issues.filter((x) => x.level === 'skip').length,
    warnCount: issues.filter((x) => x.level === 'warn').length,
  };
}

export function sortIssues(issues) {
  const ord = (c) => { const i = CATEGORY_ORDER.indexOf(c); return i < 0 ? 99 : i; };
  return issues.sort((a, b) => ord(a.category) - ord(b.category) || (a.date || '').localeCompare(b.date || '') || (a.code || '').localeCompare(b.code || '') || (a.number || '').localeCompare(b.number || ''));
}

const rocOrBlank = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? rocDate(d) : d || '');

// 問題報告 → Excel 的工作表（給 xlsx-write.js 的 writeXlsx 用）
// meta: { school, source, period: { from, to }, status, generatedAt, truncated }
export function reportSheets(report, meta = {}) {
  const issues = report.issues || []; const lines = report.lines || [];
  const groups = new Map();
  for (const x of issues) {
    const k = `${x.category}|${x.level}`;
    const g = groups.get(k) || { category: x.category, level: x.level, n: 0, hint: x.hint };
    g.n++; groups.set(k, g);
  }
  const ord = (c) => { const i = CATEGORY_ORDER.indexOf(c); return i < 0 ? 99 : i; };
  const preface = [
    '原系統總分類帳匯入　問題報告',
    meta.school ? `學校：${meta.school}` : null,
    `檔案：${meta.source || '—'}`,
    meta.period?.from ? `資料期間：${rocDate(meta.period.from)} ～ ${rocDate(meta.period.to)}` : null,
    `狀態：${meta.status || '—'}`,
    `產生時間：${meta.generatedAt || new Date().toLocaleString('zh-TW', { hour12: false })}`,
    `「未匯入」${issues.filter((x) => x.level === 'skip').length} 筆、「已匯入，請核對」${issues.filter((x) => x.level === 'warn').length} 筆。明細請看「問題清單」，未匯入的分錄請看「未匯入分錄明細」。`,
    meta.truncated || report.truncated ? '※ 問題太多，這份報告只保留前面的部分' : null,
    '',
  ].filter((x) => x !== null);
  return [
    { name: '摘要', preface, columns: [{ header: '問題類別', width: 24 }, { header: '處理結果', width: 16 }, { header: '筆數', width: 10, type: 'money' }, { header: '處理建議', width: 90, type: 'wrap' }],
      rows: [...groups.values()].sort((a, b) => ord(a.category) - ord(b.category)).map((g) => [g.category, LEVEL_TEXT[g.level] || g.level, g.n, g.hint]) },
    { name: '問題清單',
      columns: [
        { header: '序號', width: 7 }, { header: '處理結果', width: 14 }, { header: '問題類別', width: 20 }, { header: '科目代碼', width: 14 }, { header: '科目名稱', width: 22, type: 'wrap' },
        { header: '傳票號碼', width: 18 }, { header: '日期', width: 11 }, { header: '借方金額', width: 14, type: 'money' }, { header: '貸方金額', width: 14, type: 'money' },
        { header: '原檔位置', width: 18 }, { header: '問題說明', width: 60, type: 'wrap' }, { header: '備註（處理建議）', width: 60, type: 'wrap' },
      ],
      rows: issues.map((x, i) => [i + 1, LEVEL_TEXT[x.level] || x.level, x.category, x.code, x.name, x.number, rocOrBlank(x.date), x.debit || null, x.credit || null, x.where, x.detail, x.hint]) },
    { name: '未匯入分錄明細',
      columns: [
        { header: '傳票號碼', width: 18 }, { header: '日期', width: 11 }, { header: '科目代碼', width: 14 }, { header: '科目名稱', width: 22, type: 'wrap' }, { header: '摘要', width: 30, type: 'wrap' },
        { header: '借方金額', width: 14, type: 'money' }, { header: '貸方金額', width: 14, type: 'money' }, { header: '原檔位置', width: 18 }, { header: '未匯入原因', width: 60, type: 'wrap' },
      ],
      rows: lines.map((l) => [l.number, rocOrBlank(l.date), l.code, l.name, l.memo, l.debit || null, l.credit || null, l.where, l.reason]) },
  ];
}
