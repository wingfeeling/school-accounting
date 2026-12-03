// 第四階段：四大財務報表（資產負債表、綜合損益表、現金流量表、權益變動表）
//
// 四張表都從總分類帳 gl_entries 一次算出，只包含已過帳的傳票（沖銷傳票與原傳票互相抵銷），
// 所以彼此一定勾稽得起來：
//   綜合損益表的本期餘絀 → 權益變動表的「本期餘絀」
//   權益變動表的期末餘額 → 資產負債表的淨值（權益）合計
//   現金流量表：期初現金 + 本期現金淨增減 = 期末現金（＝資產負債表的現金及約當現金）
//
// 學校是財團法人，沒有「股東」：股東權益在這裡叫「淨值（權益）」，股本對應「基金」、資本公積對應「公積」、
// 保留盈餘對應「累積餘絀」、淨利對應「本期餘絀」。
//
// 年度結帳還沒做，收益、費用科目的餘額不會自動轉進淨值。資產負債表與權益變動表會把
// 「收益 − 費用」累計數當作累積餘絀的一部分（以前學年度、本學年度分開列），所以資產 = 負債 + 淨值一定成立。
// 若學校自己開傳票把收支結轉到「33 累積餘絀」，兩者相加的總數不變，報表一樣平衡。

import { HttpError } from './util.js';
import { fiscalYear } from './vouchers.js';

// ---- 科目分類（依代碼開頭，取最長相符；學校自訂的子科目跟著上層走） ----

// 現金及約當現金
const CASH = ['1101', '1102'];

// 綜合損益表
const IS_SECTIONS = [
  ['41', 'revenue'], ['42', 'revenue'], ['43', 'revenue'], ['44', 'revenue'], ['45', 'revenue'], // 營業收入
  ['46', 'other_income'], ['47', 'other_income'],                                               // 業外收入
  ['52', 'cost'], ['53', 'cost'], ['54', 'cost'], ['55', 'cost'], ['56', 'cost'],              // 營業成本（教學與活動成本）
  ['51', 'opex'],                                                                               // 營業費用（行政管理）
  ['57', 'other_expense'], ['58', 'other_expense'],                                             // 業外支出
];

// 現金流量表（間接法），資產負債科目的歸類
const CF_SECTIONS = [
  ['11', 'operating'], ['1103', 'investing'],
  ['12', 'investing'], ['13', 'investing'], ['14', 'investing'], ['1501', 'investing'],
  ['15', 'operating'],
  ['21', 'operating'], ['2101', 'financing'],
  ['22', 'financing'], ['2301', 'financing'], ['23', 'operating'],
  ['3', 'financing'], ['33', 'retained'],
];

// 權益變動表的欄
const EQ_COLUMNS = [
  { key: 'fund', prefix: '31', label: '基金', note: '相當於股本' },
  { key: 'reserve', prefix: '32', label: '公積', note: '相當於資本公積' },
  { key: 'retained', prefix: '33', label: '累積餘絀', note: '相當於保留盈餘' },
  { key: 'other', prefix: null, label: '其他權益項目', note: '含其他綜合損益' },
];

const longest = (code, table) => {
  let hit = null;
  for (const [p, v] of table) if (code.startsWith(p) && (!hit || p.length > hit[0].length)) hit = [p, v];
  return hit ? hit[1] : null;
};

function dateParam(url, name) {
  const s = url.searchParams.get(name);
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, '請選擇日期區間');
  const d = new Date(s + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new HttpError(400, '日期不存在');
  return s;
}

const dayBefore = (s) => new Date(Date.parse(s + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
const ratio = (a, b) => (b ? Math.round((a / b) * 10000) / 10000 : null);

export async function financialStatements(db, org, url) {
  const from = dateParam(url, 'from');
  const to = dateParam(url, 'to');
  if (from > to) throw new HttpError(400, '開始日期不能晚於結束日期');
  const sm = org.fiscal_year_start_month;
  const openDate = dayBefore(from);
  const fyOpen = fiscalYear(openDate, sm);
  const fyClose = fiscalYear(to, sm);

  const accounts = (await db.prepare(
    'SELECT id, code, name, category, normal_balance, parent_id, level, is_postable FROM accounts WHERE org_id = ? ORDER BY code'
  ).bind(org.id).all()).results;
  // 每個科目、每個學年度：期初前的餘額（借減貸）與本期借貸發生額
  const sums = (await db.prepare(
    `SELECT account_id, fiscal_year,
       SUM(CASE WHEN entry_date < ?1 THEN debit - credit ELSE 0 END) AS before,
       SUM(CASE WHEN entry_date >= ?1 THEN debit ELSE 0 END) AS debit,
       SUM(CASE WHEN entry_date >= ?1 THEN credit ELSE 0 END) AS credit
     FROM gl_entries WHERE org_id = ?3 AND entry_date <= ?2 GROUP BY account_id, fiscal_year`
  ).bind(from, to, org.id).all()).results;

  const byId = new Map(accounts.map((a) => [a.id, a]));
  // 報表上的「列」用第 3 層科目（例如 1105 應收帳款）；學校自訂的更細科目併到這一層
  const lineOf = (a) => { let x = a; while (x.level > 3 && byId.has(x.parent_id)) x = byId.get(x.parent_id); return x; };
  const groupOf = (a) => { let x = a; while (x.level > 2 && byId.has(x.parent_id)) x = byId.get(x.parent_id); return x; };

  // 每個科目的：期初餘額 open、期末餘額 close（借減貸）、本期借貸
  const acc = new Map();
  let surplus = { open_prior: 0, open_current: 0, close_prior: 0, close_current: 0 }; // 收支累計（貸減借）
  for (const s of sums) {
    const a = byId.get(s.account_id);
    if (!a) continue;
    const r = acc.get(a.id) || { a, open: 0, debit: 0, credit: 0 };
    r.open += s.before; r.debit += s.debit; r.credit += s.credit;
    acc.set(a.id, r);
    if (a.category === 'revenue' || a.category === 'expense') {
      const openAmt = -s.before;
      const closeAmt = -(s.before + s.debit - s.credit);
      if (s.fiscal_year < fyOpen) surplus.open_prior += openAmt; else surplus.open_current += openAmt;
      if (s.fiscal_year < fyClose) surplus.close_prior += closeAmt; else surplus.close_current += closeAmt;
    }
  }
  for (const r of acc.values()) r.close = r.open + r.debit - r.credit;

  // ---------- 綜合損益表 ----------
  const isLines = {};
  const isSection = (a) => {
    if (a.category === 'expense' && /所得稅/.test(a.name)) return 'tax';
    return longest(a.code, IS_SECTIONS) || (a.category === 'revenue' ? 'revenue' : 'opex');
  };
  for (const r of acc.values()) {
    if (r.a.category !== 'revenue' && r.a.category !== 'expense') continue;
    const sec = isSection(r.a);
    const sign = r.a.category === 'revenue' || sec === 'revenue' || sec === 'other_income' ? 1 : -1;
    const amt = sign * (r.credit - r.debit); // 收入：貸減借；成本費用：借減貸
    if (!amt) continue;
    const line = sec === 'tax' ? r.a : lineOf(r.a);
    const list = (isLines[sec] ||= new Map());
    const cur = list.get(line.id) || { code: line.code, name: line.name, amount: 0 };
    cur.amount += amt; list.set(line.id, cur);
  }
  const sec = (k) => {
    const lines = [...(isLines[k]?.values() || [])].filter((l) => l.amount).sort((x, y) => x.code.localeCompare(y.code));
    return { lines, total: lines.reduce((t, l) => t + l.amount, 0) };
  };
  const revenue = sec('revenue'); const cost = sec('cost'); const opex = sec('opex');
  const otherIncome = sec('other_income'); const otherExpense = sec('other_expense'); const tax = sec('tax');
  const gross = revenue.total - cost.total;
  const operating = gross - opex.total;
  const preTax = operating + otherIncome.total - otherExpense.total;
  const netIncome = preTax - tax.total;
  const oci = 0; // 學校科目表沒有其他綜合損益科目；有的話會出現在權益變動表的「其他權益項目」
  const incomeStatement = {
    revenue, cost, gross_profit: gross, opex, operating_income: operating,
    other_income: otherIncome, other_expense: otherExpense, pre_tax_income: preTax, tax, net_income: netIncome,
    other_comprehensive_income: oci, comprehensive_income: netIncome + oci,
    ratios: {
      gross_margin: ratio(gross, revenue.total),
      operating_margin: ratio(operating, revenue.total),
      net_margin: ratio(netIncome, revenue.total),
    },
  };

  // ---------- 資產負債表（期初＝開始日前一天、期末＝結束日） ----------
  function sheet(which) {
    const sections = { asset: new Map(), liability: new Map(), equity: new Map() };
    for (const r of acc.values()) {
      const cat = r.a.category;
      if (!sections[cat]) continue;
      const bal = cat === 'asset' ? r[which] : -r[which]; // 資產：借減貸；負債、淨值：貸減借
      if (!bal) continue;
      const g = groupOf(r.a); const l = lineOf(r.a);
      const grp = sections[cat].get(g.id) || { code: g.code, name: g.name, lines: new Map(), total: 0 };
      const line = grp.lines.get(l.id) || { code: l.code, name: l.name, amount: 0 };
      line.amount += bal; grp.total += bal;
      grp.lines.set(l.id, line); sections[cat].set(g.id, grp);
    }
    // 尚未結轉的收支差額，列在累積餘絀
    const prior = which === 'open' ? surplus.open_prior : surplus.close_prior;
    const current = which === 'open' ? surplus.open_current : surplus.close_current;
    if (prior || current) {
      const g33 = accounts.find((a) => a.category === 'equity' && a.code === '33');
      const key = g33?.id || 'virtual-33';
      const grp = sections.equity.get(key) || { code: g33?.code || '33', name: g33?.name || '累積餘絀', lines: new Map(), total: 0 };
      const fy = which === 'open' ? fyOpen : fyClose;
      if (prior) grp.lines.set('v-prior', { code: '', name: `以前學年度餘絀（${fy - 1} 學年度以前，尚未結轉）`, amount: prior, virtual: 1 });
      if (current) grp.lines.set('v-current', { code: '', name: `${fy} 學年度餘絀（尚未結轉）`, amount: current, virtual: 1 });
      grp.total += prior + current;
      sections.equity.set(key, grp);
    }
    const out = {};
    for (const [cat, m] of Object.entries(sections)) {
      const groups = [...m.values()].map((g) => ({ ...g, lines: [...g.lines.values()].filter((l) => l.amount).sort((x, y) => (x.virtual || 0) - (y.virtual || 0) || x.code.localeCompare(y.code)) }))
        .filter((g) => g.lines.length).sort((x, y) => x.code.localeCompare(y.code));
      out[cat] = { groups, total: groups.reduce((t, g) => t + g.total, 0) };
    }
    const currentAssets = out.asset.groups.filter((g) => g.code.startsWith('11')).reduce((t, g) => t + g.total, 0);
    const currentLiab = out.liability.groups.filter((g) => g.code.startsWith('21')).reduce((t, g) => t + g.total, 0);
    const cash = [...acc.values()].filter((r) => CASH.some((p) => r.a.code.startsWith(p))).reduce((t, r) => t + r[which], 0);
    return {
      date: which === 'open' ? openDate : to,
      fiscal_year: which === 'open' ? fyOpen : fyClose,
      ...out,
      liabilities_and_equity: out.liability.total + out.equity.total,
      balanced: out.asset.total === out.liability.total + out.equity.total,
      current_assets: currentAssets, current_liabilities: currentLiab, cash,
      ratios: {
        current_ratio: ratio(currentAssets, currentLiab),
        debt_ratio: ratio(out.liability.total, out.asset.total),
        equity_ratio: ratio(out.equity.total, out.asset.total),
      },
    };
  }
  const bsOpen = sheet('open');
  const bsClose = sheet('close');

  // ---------- 現金流量表（間接法） ----------
  // 每張傳票借貸平衡，所以「現金的變動 = 其他所有科目（貸減借）的合計」，三大活動加起來一定等於現金淨增減。
  const cf = { operating: new Map(), investing: new Map(), financing: new Map() };
  let depreciation = 0; let retainedAdj = 0;
  const addCf = (k, a, amt, label) => {
    const l = lineOf(a);
    const cur = cf[k].get(l.id) || { code: l.code, name: label ? label(l) : l.name, amount: 0 };
    cur.amount += amt; cf[k].set(l.id, cur);
  };
  for (const r of acc.values()) {
    const { a } = r;
    if (!['asset', 'liability', 'equity'].includes(a.category)) continue;
    if (CASH.some((p) => a.code.startsWith(p))) continue;
    const amt = r.credit - r.debit; // 對現金的影響
    if (!amt) continue;
    // 累計折舊、累計攤銷這類資產的抵銷科目：非現金費用，加回
    if (a.category === 'asset' && a.normal_balance === 'credit' && /^1[34]/.test(a.code)) { depreciation += amt; continue; }
    const k = longest(a.code, CF_SECTIONS) || (a.category === 'asset' ? 'investing' : a.category === 'liability' ? 'operating' : 'financing');
    if (k === 'retained') { retainedAdj += amt; continue; }
    const verb = (l) => (a.category === 'asset' ? `${l.name}（增加）減少` : `${l.name}增加（減少）`);
    addCf(k, a, amt, k === 'operating' ? verb : null);
  }
  const cfList = (m) => [...m.values()].filter((l) => l.amount).sort((x, y) => x.code.localeCompare(y.code));
  const opLines = [
    { code: '', name: '本期餘絀（淨利）', amount: netIncome, kind: 'net_income' },
    ...(depreciation ? [{ code: '', name: '折舊及攤銷（加回非現金費用）', amount: depreciation, kind: 'adjust' }] : []),
    ...(retainedAdj ? [{ code: '', name: '累積餘絀直接增減（結轉或前期調整）', amount: retainedAdj, kind: 'adjust' }] : []),
    ...cfList(cf.operating),
  ];
  const total = (ls) => ls.reduce((t, l) => t + l.amount, 0);
  const inv = cfList(cf.investing); const fin = cfList(cf.financing);
  const cashFlow = {
    operating: { lines: opLines, total: total(opLines) },
    investing: { lines: inv, total: total(inv) },
    financing: { lines: fin, total: total(fin) },
    opening_cash: bsOpen.cash, closing_cash: bsClose.cash,
  };
  cashFlow.net_change = cashFlow.operating.total + cashFlow.investing.total + cashFlow.financing.total;
  cashFlow.reconciled = cashFlow.opening_cash + cashFlow.net_change === cashFlow.closing_cash;
  cashFlow.ratios = { cash_to_income: ratio(cashFlow.operating.total, netIncome) };

  // ---------- 權益變動表 ----------
  const colOf = (a) => (EQ_COLUMNS.find((c) => c.prefix && a.code.startsWith(c.prefix)) || EQ_COLUMNS.at(-1)).key;
  const zero = () => Object.fromEntries(EQ_COLUMNS.map((c) => [c.key, 0]));
  const eq = { opening: zero(), net_income: zero(), increase: zero(), decrease: zero(), closing: zero() };
  for (const r of acc.values()) {
    if (r.a.category !== 'equity') continue;
    const k = colOf(r.a);
    eq.opening[k] += -r.open; eq.increase[k] += r.credit; eq.decrease[k] -= r.debit; eq.closing[k] += -r.close;
  }
  eq.opening.retained += surplus.open_prior + surplus.open_current;
  eq.closing.retained += surplus.close_prior + surplus.close_current;
  eq.net_income.retained = netIncome;
  const rowTotal = (row) => EQ_COLUMNS.reduce((t, c) => t + row[c.key], 0);
  const rows = [
    { key: 'opening', label: `期初餘額（${openDate}）`, values: eq.opening },
    { key: 'net_income', label: '本期餘絀（淨利轉入）', values: eq.net_income },
    { key: 'increase', label: '本期增加（增資、捐贈、結轉及其他）', values: eq.increase },
    { key: 'decrease', label: '本期減少（減資、分配及其他）', values: eq.decrease },
    { key: 'closing', label: `期末餘額（${to}）`, values: eq.closing },
  ].map((r) => ({ ...r, total: rowTotal(r.values) }));
  const usedCols = EQ_COLUMNS.filter((c) => c.key !== 'other' || rows.some((r) => r.values.other));
  const movement = rows.slice(0, 4).reduce((t, r) => t + r.total, 0);
  // 結轉傳票會讓收支科目減少、累積餘絀增加，兩邊抵銷，所以期末 = 期初 + 本期各項變動
  const closingCheck = rows[4].total === bsClose.equity.total;
  const equityChanges = {
    columns: usedCols.map(({ key, label, note }) => ({ key, label, note })),
    rows,
    roll_forward_ok: movement === rows[4].total,
  };

  const checks = [
    { key: 'bs', label: '資產負債表：資產 = 負債 + 淨值（權益）', ok: bsOpen.balanced && bsClose.balanced },
    { key: 'is_eq', label: '綜合損益表 → 權益變動表：本期餘絀相同', ok: incomeStatement.net_income === eq.net_income.retained },
    { key: 'eq_bs', label: '權益變動表 → 資產負債表：期初、期末權益相同', ok: closingCheck && rows[0].total === bsOpen.equity.total && movement === rows[4].total },
    { key: 'cf_bs', label: '現金流量表 → 資產負債表：期初現金 + 本期淨增減 = 期末現金', ok: cashFlow.reconciled },
  ];

  return {
    from, to, open_date: openDate, fiscal_year: fyClose,
    balance_sheet: { opening: bsOpen, closing: bsClose },
    income_statement: incomeStatement,
    cash_flow: cashFlow,
    equity_changes: equityChanges,
    checks,
  };
}
