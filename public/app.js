import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';

// ---------- 小工具 ----------
const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v; // 用 CSSOM 設定，網站的安全政策（CSP）才不會擋
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
function toast(msg, bad = false) {
  const t = $('toast'); t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3200);
}
const fmtTime = (s) => (s ? new Date(s).toLocaleString('zh-TW', { hour12: false }) : '—');

const CATEGORY = { asset: '資產', liability: '負債', equity: '淨值', revenue: '收益', expense: '成本與費用' };
const NORMAL = { debit: '借', credit: '貸' };
const ACTION = { create: '新增', update: '修改', seed: '套用範本', submit: '送審', reject: '退回', post: '核准過帳', void: '作廢', reverse: '沖銷', import: '匯入', rollback: '復原匯入' };
const FIELD = { name: '名稱', description: '說明', normal_balance: '正常餘額', is_postable: '明細／統制', is_active: '啟用狀態' };
const ENTITY = { org: '學校', membership: '成員', account: '科目', accounts: '科目表', voucher: '傳票', import: '原系統資料', party: '客戶供應商', party_import: '客戶供應商匯入' };
const CAN = {
  write: ['admin', 'accountant'], vwrite: ['admin', 'accountant', 'cashier'], approve: ['admin', 'approver'], party: ['admin', 'accountant'], members: ['admin'], audit: ['admin', 'accountant', 'approver'], settings: ['admin'], import: ['admin'],
};

const state = { auth: null, me: null, orgId: localStorage.getItem('orgId'), role: null, tab: 'vouchers', voucher: null, vfilter: 'open', vq: '', accounts: [], expanded: new Set(), showInactive: false, q: '' };

async function api(method, path, body) {
  const token = await state.auth.currentUser.getIdToken();
  const res = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `錯誤 ${res.status}`); e.status = res.status; throw e; }
  return data;
}

// ---------- 對話框 ----------
function dialog(title, fields, onSubmit, okText = '儲存') {
  const dlg = $('dlg');
  $('dlg-title').textContent = title;
  $('dlg-ok').textContent = okText;
  const body = $('dlg-body'); body.replaceChildren();
  const inputs = {};
  for (const f of fields) {
    let input;
    if (f.type === 'select') {
      input = h('select', { name: f.name }, f.options.map(([v, l]) => h('option', { value: v, selected: v === f.value }, l)));
    } else if (f.type === 'checkbox') {
      input = h('input', { type: 'checkbox', name: f.name, checked: !!f.value });
    } else if (f.type === 'static') {
      input = h('div', { class: 'static' }, f.value);
    } else {
      input = h('input', { type: f.type || 'text', name: f.name, value: f.value ?? '', required: f.required, placeholder: f.placeholder || '', inputmode: f.inputmode });
    }
    inputs[f.name] = input;
    body.append(h('label', { class: 'field' + (f.type === 'checkbox' ? ' check' : '') },
      f.type === 'checkbox' ? [input, h('span', {}, f.label)] : [h('span', {}, f.label), input],
      f.hint ? h('small', { class: 'muted' }, f.hint) : null));
  }
  $('dlg-error').hidden = true;
  const form = $('dlg-form');
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const vals = {};
    for (const [k, el] of Object.entries(inputs)) {
      if (el.tagName === 'DIV') continue;
      vals[k] = el.type === 'checkbox' ? el.checked : el.value.trim();
    }
    $('dlg-ok').disabled = true; $('dlg-ok').classList.add('busy');
    try { await onSubmit(vals); dlg.close(); }
    catch (err) { $('dlg-error').textContent = err.message; $('dlg-error').hidden = false; }
    finally { $('dlg-ok').disabled = false; $('dlg-ok').classList.remove('busy'); }
  };
  dlg.showModal();
}

// ---------- 主畫面 ----------
async function loadMe() {
  state.me = await api('GET', '/api/me');
  $('me').textContent = state.me.user.email + (state.me.user.is_super_admin ? '（平台管理員）' : '');
  const sel = $('org-select'); sel.replaceChildren();
  for (const o of state.me.orgs) sel.append(h('option', { value: o.id }, o.short_name || o.name));
  if (!state.me.orgs.some((o) => o.id === state.orgId)) state.orgId = state.me.orgs[0]?.id || null;
  sel.value = state.orgId || '';
  sel.hidden = !state.me.orgs.length;
  sel.onchange = () => { state.voucher = null; state.report = null; state.imp = null; state.coa = null; state.party = null; state.pimp = null; state.orgId = sel.value; localStorage.setItem('orgId', sel.value); state.expanded.clear(); render(); };
}

function renderTabs() {
  const org = state.me.orgs.find((o) => o.id === state.orgId);
  state.role = org?.role || null;
  const tabs = [];
  if (org) {
    tabs.push(['vouchers', '傳票']);
    tabs.push(['reports', '報表']);
    tabs.push(['accounts', '會計科目']);
    tabs.push(['parties', '客戶供應商']);
    if (CAN.import.includes(state.role)) tabs.push(['import', '資料匯入']);
    if (CAN.members.includes(state.role)) tabs.push(['members', '成員與權限']);
    if (CAN.audit.includes(state.role)) tabs.push(['audit', '稽核紀錄']);
    if (CAN.settings.includes(state.role)) tabs.push(['settings', '學校設定']);
  }
  if (state.me.user.is_super_admin) tabs.push(['orgs', '所有學校']);
  if (!tabs.some(([k]) => k === state.tab)) state.tab = tabs[0]?.[0];
  $('tabs').replaceChildren(...tabs.map(([k, l]) =>
    h('button', { class: 'tab' + (k === state.tab ? ' on' : ''), onclick: () => { state.tab = k; state.voucher = null; state.party = null; state.pimp = null; render(); } }, l)));
  if (org) $('tabs').append(h('span', { class: 'role-chip' }, '我的角色：' + state.me.roles[state.role]));
}

async function render() {
  renderTabs();
  const view = $('view');
  view.replaceChildren(h('p', { class: 'muted' }, '載入中…'));
  try {
    if (!state.tab) return view.replaceChildren(h('div', { class: 'empty' }, h('h2', {}, '尚未加入任何學校'), h('p', { class: 'muted' }, '請聯絡學校的系統管理員把你的帳號加入名單。')));
    const fn = { vouchers: viewVouchers, reports: viewReports, accounts: viewAccounts, members: viewMembers, audit: viewAudit, settings: viewSettings, orgs: viewOrgs, import: viewImport, parties: viewParties }[state.tab];
    view.replaceChildren(await fn());
  } catch (err) {
    view.replaceChildren(h('p', { class: 'error' }, err.message));
  }
}

// ---------- 會計科目 ----------
async function viewAccounts() {
  state.accounts = await api('GET', `/api/orgs/${state.orgId}/accounts`);
  if (!state.expanded.size) state.accounts.filter((a) => a.level <= 1).forEach((a) => state.expanded.add(a.id));
  const canWrite = CAN.write.includes(state.role);
  const wrap = h('section', {});
  const tableHost = h('div', { class: 'table-wrap' });

  const bar = h('div', { class: 'toolbar' },
    h('input', { type: 'search', placeholder: '搜尋代碼或名稱', value: state.q, oninput: (e) => { state.q = e.target.value.trim(); draw(); } }),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: state.showInactive, onchange: (e) => { state.showInactive = e.target.checked; draw(); } }), h('span', {}, '顯示已停用')),
    h('div', { class: 'spacer' }),
    h('button', { class: 'btn ghost', onclick: () => { state.accounts.forEach((a) => state.expanded.add(a.id)); draw(); } }, '全部展開'),
    h('button', { class: 'btn ghost', onclick: () => { state.expanded.clear(); draw(); } }, '全部收合'),
    CAN.import.includes(state.role) ? h('button', { class: 'btn', title: '下載範本、填好會計科目後一次匯入', onclick: () => { state.tab = 'import'; state.coa = null; render(); } }, '⤓ 用 Excel 匯入科目') : null,
  );

  function draw() {
    const kids = {};
    for (const a of state.accounts) (kids[a.parent_id || 'root'] ||= []).push(a);
    const q = state.q.toLowerCase();
    const rows = [];
    const visible = (a) => state.showInactive || a.is_active;
    if (q) {
      for (const a of state.accounts) if (visible(a) && (a.code.includes(q) || a.name.toLowerCase().includes(q))) rows.push(a);
    } else {
      const walk = (pid) => { for (const a of kids[pid] || []) { if (!visible(a)) continue; rows.push(a); if (state.expanded.has(a.id)) walk(a.id); } };
      walk('root');
    }
    const tbody = h('tbody', {}, rows.map((a) => {
      const hasKids = (kids[a.id] || []).length > 0;
      const open = state.expanded.has(a.id);
      return h('tr', { class: (a.is_active ? '' : 'inactive ') + (a.level === 1 ? 'lvl1' : '') },
        h('td', { class: 'code' }, h('span', { style: `padding-left:${q ? 0 : (a.level - 1) * 18}px` },
          hasKids && !q ? h('button', { class: 'twisty', 'aria-label': open ? '收合' : '展開', onclick: () => { open ? state.expanded.delete(a.id) : state.expanded.add(a.id); draw(); } }, open ? '▾' : '▸') : h('span', { class: 'twisty-pad' }),
          a.code)),
        h('td', {}, a.name, a.description ? h('div', { class: 'desc' }, a.description) : null),
        h('td', {}, CATEGORY[a.category]),
        h('td', { class: 'center' }, NORMAL[a.normal_balance]),
        h('td', {}, a.is_postable ? h('span', { class: 'pill ok' }, '明細（可記帳）') : h('span', { class: 'pill' }, '統制')),
        h('td', {}, a.is_active ? '' : h('span', { class: 'pill off' }, '已停用')),
        h('td', { class: 'actions' }, canWrite ? [
          a.is_active ? h('button', { class: 'link', onclick: () => addChild(a) }, '新增子科目') : null,
          h('button', { class: 'link', onclick: () => editAccount(a) }, '編輯'),
        ] : null));
    }));
    tableHost.replaceChildren(h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, ['代碼', '名稱', '類別', '餘額', '性質', '狀態', ''].map((t) => h('th', {}, t)))), tbody));
    if (!rows.length) tableHost.append(h('p', { class: 'muted pad' }, '沒有符合的科目'));
  }

  function suggestCode(parent) {
    const sibs = state.accounts.filter((a) => a.parent_id === parent.id).map((a) => a.code);
    const len = parent.code.length >= 4 ? parent.code.length + 2 : parent.code.length + (parent.level === 1 ? 1 : 2);
    for (let i = 1; i < 100; i++) {
      const c = parent.code + String(i).padStart(len - parent.code.length, '0');
      if (!sibs.includes(c) && !state.accounts.some((a) => a.code === c)) return c;
    }
    return parent.code;
  }

  function addChild(parent) {
    dialog(`在「${parent.code} ${parent.name}」下新增科目`, [
      { name: 'code', label: '科目代碼', value: suggestCode(parent), required: true, inputmode: 'numeric', hint: `需以 ${parent.code} 開頭` },
      { name: 'name', label: '科目名稱', required: true },
      { name: 'normal_balance', label: '正常餘額', type: 'select', value: parent.normal_balance, options: [['debit', '借方'], ['credit', '貸方']] },
      { name: 'is_postable', label: '明細科目（可直接記帳）', type: 'checkbox', value: true },
      { name: 'description', label: '說明（選填）' },
    ], async (v) => {
      const acc = await api('POST', `/api/orgs/${state.orgId}/accounts`, { ...v, parent_id: parent.id });
      state.expanded.add(parent.id);
      toast(`已新增 ${acc.code} ${acc.name}`);
      render();
    }, '新增');
  }

  function editAccount(a) {
    dialog(`編輯科目 ${a.code}`, [
      { name: '_code', label: '科目代碼', type: 'static', value: `${a.code}（建立後不能修改）` },
      { name: 'name', label: '科目名稱', value: a.name, required: true },
      { name: 'normal_balance', label: '正常餘額', type: 'select', value: a.normal_balance, options: [['debit', '借方'], ['credit', '貸方']] },
      { name: 'is_postable', label: '明細科目（可直接記帳）', type: 'checkbox', value: a.is_postable },
      { name: 'is_active', label: '啟用中', type: 'checkbox', value: a.is_active, hint: '科目不能刪除，不用的科目請停用' },
      { name: 'description', label: '說明（選填）', value: a.description || '' },
    ], async (v) => {
      delete v._code;
      await api('PATCH', `/api/orgs/${state.orgId}/accounts/${a.id}`, v);
      toast('已儲存');
      render();
    });
  }

  draw();
  const total = state.accounts.filter((a) => a.is_active).length;
  wrap.append(h('div', { class: 'page-head' }, h('h2', {}, '會計科目表'), h('span', { class: 'muted' }, `啟用中 ${total} 個科目`)), bar, tableHost);
  return wrap;
}

// ---------- 傳票 ----------
const VTYPE = { receipt: '收入傳票', payment: '支出傳票', transfer: '轉帳傳票' };
// 往來科目（應收、應付、預收付、代收付、保證金）：建議填客供商（和後端 vouchers.js 的清單相同）
const PARTY_PREFIXES = ['1104', '1105', '1106', '1109', '1202', '1501', '1503', '2102', '2103', '2104', '2105', '2106', '2107', '2202', '2301'];
const NEEDS_PARTY = (code) => PARTY_PREFIXES.some((p) => code.startsWith(p));
const VSTATUS = { draft: ['草稿', ''], submitted: ['待核准', 'warn'], posted: ['已過帳', 'ok'], reversed: ['已沖銷', 'off'], void: ['已作廢', 'off'] };
const money = (n) => (n || n === 0 ? Number(n).toLocaleString('zh-TW') : '');
const parseMoney = (s) => { const t = String(s || '').replace(/[,\s]/g, ''); return t === '' ? 0 : Number(t); };
const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const statusPill = (st) => h('span', { class: 'pill ' + VSTATUS[st][1] }, VSTATUS[st][0]);
const VFILTERS = [['open', '處理中', 'draft,submitted'], ['submitted', '待核准', 'submitted'], ['posted', '已入帳', 'posted,reversed'], ['all', '全部', '']];

function askReason(title, label, okText, fn) {
  dialog(title, [{ name: 'reason', label, required: true }], (v) => fn(v.reason), okText);
}

async function viewVouchers() {
  if (state.voucher?.mode === 'edit') return voucherEditor(state.voucher);
  if (state.voucher?.id) return voucherDetail(state.voucher.id);
  const f = VFILTERS.find((x) => x[0] === state.vfilter) || VFILTERS[0];
  const qs = new URLSearchParams(); if (f[2]) qs.set('status', f[2]); if (state.vq) qs.set('q', state.vq);
  const rows = await api('GET', `/api/orgs/${state.orgId}/vouchers?${qs}`);
  const canWrite = CAN.vwrite.includes(state.role);
  const search = h('input', { type: 'search', placeholder: '搜尋傳票號碼、摘要、對象', value: state.vq,
    onkeydown: (e) => { if (e.key === 'Enter') { state.vq = e.target.value.trim(); render(); } } });
  return h('section', {},
    h('div', { class: 'page-head' }, h('h2', {}, '傳票'), h('div', { class: 'spacer' }),
      canWrite ? h('button', { class: 'btn primary', onclick: () => { state.voucher = { mode: 'edit' }; render(); } }, '＋ 新增傳票') : null),
    h('div', { class: 'toolbar' },
      h('div', { class: 'seg' }, VFILTERS.map(([k, l]) => h('button', { class: k === f[0] ? 'on' : '', onclick: () => { state.vfilter = k; render(); } }, l))),
      search, h('button', { class: 'btn ghost', onclick: () => { state.vq = search.value.trim(); render(); } }, '搜尋')),
    rows.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'grid click' },
      h('thead', {}, h('tr', {}, ['日期', '號碼', '種類', '摘要', '對象', h('span', { class: 'num' }, '金額'), '狀態', '製票人'].map((t) => h('th', {}, t)))),
      h('tbody', {}, rows.map((v) => h('tr', { tabindex: 0, onclick: () => { state.voucher = { id: v.id }; render(); }, onkeydown: (e) => { if (e.key === 'Enter') { state.voucher = { id: v.id }; render(); } } },
        h('td', { class: 'nowrap' }, v.voucher_date), h('td', { class: 'code' }, v.number || h('span', { class: 'muted' }, '（未編號）')),
        h('td', { class: 'nowrap' }, VTYPE[v.voucher_type]),
        h('td', {}, v.description, v.reversal_of_id ? h('span', { class: 'pill tiny' }, '沖銷') : null, v.import_batch_id ? h('span', { class: 'pill tiny' }, '原系統匯入') : null),
        h('td', {}, v.counterparty || ''), h('td', { class: 'num' }, money(v.total)), h('td', {}, statusPill(v.status)),
        h('td', { class: 'muted small' }, v.created_by_email.split('@')[0]))))))
      : h('div', { class: 'empty' }, h('h2', {}, state.vq ? '找不到符合的傳票' : '這裡還沒有傳票'),
        h('p', { class: 'muted' }, canWrite ? '按右上角「新增傳票」開始記帳。' : '目前沒有需要處理的傳票。')));
}

async function voucherDetail(id) {
  const v = await api('GET', `/api/orgs/${state.orgId}/vouchers/${id}`);
  const back = () => { state.voucher = null; render(); };
  const act = async (path, body, msg) => {
    try { const r = await api('POST', `/api/orgs/${state.orgId}/vouchers/${id}/${path}`, body || {}); toast(msg(r)); render(); }
    catch (err) { toast(err.message, true); throw err; }
  };
  const me = state.me.user.id;
  const canWrite = CAN.vwrite.includes(state.role);
  const canApprove = CAN.approve.includes(state.role);
  const btns = [];
  if (v.status === 'draft' && canWrite) {
    btns.push(h('button', { class: 'btn', onclick: () => { state.voucher = { mode: 'edit', id, data: v }; render(); } }, '修改'));
    btns.push(h('button', { class: 'btn', onclick: () => askReason('作廢這張草稿', '作廢原因', '作廢', (reason) => act('void', { reason }, () => '已作廢')) }, '作廢'));
    btns.push(h('button', { class: 'btn primary', onclick: () => act('submit', {}, () => '已送審，等待主管核准').catch(() => {}) }, '送審'));
  }
  if (v.status === 'submitted' && canApprove) {
    btns.push(h('button', { class: 'btn', onclick: () => askReason('退回傳票', '退回原因（製票人會看到）', '退回', (reason) => act('reject', { reason }, () => '已退回給製票人')) }, '退回'));
    const self = v.created_by === me || v.submitted_by === me;
    btns.push(h('button', { class: 'btn primary', title: self ? '依內部控制規定，製票或送審的人不能核准自己的傳票' : '',
      onclick: () => act('post', {}, (r) => `已過帳，傳票號碼 ${r.number}`).catch(() => {}) }, '核准過帳'));
  }
  if (v.status === 'posted' && canApprove && !v.reversal_of_id) {
    btns.push(h('button', { class: 'btn danger', onclick: () => dialog(`沖銷 ${v.number}`, [
      { name: '_n', type: 'static', label: '說明', value: '系統會產生一張借貸相反的新傳票並直接過帳，原傳票保留不動、標記為已沖銷。如果要更正，沖銷後再開一張正確的傳票。' },
      { name: 'reason', label: '沖銷原因', required: true },
      { name: 'voucher_date', label: '沖銷日期', type: 'date', value: today() },
    ], (vals) => act('reverse', { reason: vals.reason, voucher_date: vals.voucher_date }, (r) => `已沖銷，新傳票號碼 ${r.reversal.number}`), '確定沖銷') }, '沖銷'));
  }
  if (canWrite && v.status !== 'void') {
    btns.unshift(h('button', { class: 'btn ghost', onclick: () => { state.voucher = { mode: 'edit', copyFrom: v }; render(); } }, '複製為新傳票'));
  }
  const link = (vid, num) => h('button', { class: 'link', onclick: () => { state.voucher = { id: vid }; render(); } }, num);
  const totals = v.lines.reduce((t, l) => [t[0] + l.debit, t[1] + l.credit], [0, 0]);
  const HIST = { create: '建立', update: '修改', submit: '送審', reject: '退回', post: '核准過帳', void: '作廢', reverse: '被沖銷' };
  return h('section', {},
    h('div', { class: 'page-head' }, h('button', { class: 'link back', onclick: back }, '← 傳票列表')),
    h('div', { class: 'voucher card' },
      h('div', { class: 'v-head' },
        h('div', {}, h('div', { class: 'v-type' }, VTYPE[v.voucher_type]), h('div', { class: 'v-num code' },
          v.number ? (['draft', 'submitted'].includes(v.status) ? `${v.number}（指定號碼，核准後使用）` : v.number) : '（核准時自動編號）')),
        h('div', { class: 'spacer' }), statusPill(v.status)),
      v.reject_reason && v.status === 'draft' ? h('p', { class: 'notice warn' }, `主管退回：${v.reject_reason}`) : null,
      v.import_batch_id ? h('p', { class: 'notice' }, `這張傳票是從原會計系統匯入的（${v.import_source || '匯入檔案'}，${fmtTime(v.imported_at)}），保留原系統的傳票號碼。`) : null,
      v.reversal_of_id ? h('p', { class: 'notice' }, '這是沖銷傳票，沖銷 ', link(v.reversal_of_id, v.reversal_of_number)) : null,
      v.reversed_by_id ? h('p', { class: 'notice' }, '這張傳票已被 ', link(v.reversed_by_id, v.reversed_by_number), ' 沖銷') : null,
      v.status === 'draft' && v.lines.reduce((t, l) => t + l.debit - l.credit, 0) !== 0
        ? h('p', { class: 'notice bad' }, `借貸還不平衡（相差 ${money(Math.abs(v.lines.reduce((t, l) => t + l.debit - l.credit, 0)))} 元），請先修改再送審`) : null,
      ...(v.status === 'draft' || v.status === 'submitted' ? v.warnings.map((w) => h('p', { class: 'notice warn' }, '提醒：' + w)) : []),
      h('dl', { class: 'v-meta' },
        h('dt', {}, '日期'), h('dd', {}, `${v.voucher_date}（${v.fiscal_year} 學年度）`),
        h('dt', {}, '摘要'), h('dd', {}, v.description),
        h('dt', {}, '收付款對象'), h('dd', {}, v.counterparty || '—'),
        h('dt', {}, '附件'), h('dd', {}, v.attachments ? `${v.attachments} 張` : '—')),
      h('div', { class: 'table-wrap flat' }, h('table', { class: 'grid' },
        h('thead', {}, h('tr', {}, ['序號', '會計科目', '項目名稱', '客供商', '專案', h('span', { class: 'num' }, '借方金額'), h('span', { class: 'num' }, '貸方金額'), '摘要'].map((t) => h('th', {}, t)))),
        h('tbody', {}, v.lines.map((l, i) => h('tr', {},
          h('td', { class: 'num muted' }, i + 1), h('td', { class: 'code' }, l.code), h('td', {}, l.account_name),
          h('td', {}, l.party_code ? [h('span', { class: 'code' }, l.party_code), ' ', l.party_name] : ''),
          h('td', { class: 'code' }, l.project_code || ''),
          h('td', { class: 'num' }, l.debit ? money(l.debit) : ''), h('td', { class: 'num' }, l.credit ? money(l.credit) : ''),
          h('td', {}, l.memo || '')))),
        h('tfoot', {}, h('tr', {}, h('td', { colspan: 5 }, '合計'), h('td', { class: 'num' }, money(totals[0])), h('td', { class: 'num' }, money(totals[1])), h('td', {}))))),
      h('div', { class: 'v-actions' }, btns)),
    v.history.length ? h('h3', { class: 'sub' }, '處理歷程') : null,
    !v.history.length ? null : h('ol', { class: 'timeline' }, v.history.map((x) => h('li', {},
      h('span', { class: 'nowrap muted' }, fmtTime(x.created_at)), ' ', h('b', {}, HIST[x.action] || x.action), ' · ', x.actor_email,
      x.reason ? h('div', { class: 'muted small' }, x.reason) : null))));
}

async function voucherEditor(ctxV) {
  const [accs, parties, projects] = await Promise.all([api('GET', `/api/orgs/${state.orgId}/accounts`),
    api('GET', `/api/orgs/${state.orgId}/parties`), api('GET', `/api/orgs/${state.orgId}/projects`)]);
  state.accounts = accs;
  const activeParties = parties.filter((p) => p.is_active);
  const pLabel = (p) => `${p.code} ${p.short_name}`;
  const partyByLabel = new Map(activeParties.map((p) => [pLabel(p), p]));
  const partyByCode = new Map(activeParties.map((p) => [p.code, p]));
  const findParty = (t) => partyByLabel.get(t) || partyByCode.get(t.trim()) || null;
  const pdl = h('datalist', { id: 'party-list' }, activeParties.map((p) => h('option', { value: pLabel(p) }, PKIND_SHORT[p.kind])));
  const projDl = h('datalist', { id: 'proj-list' }, projects.map((p) => h('option', { value: p.code })));
  const src = ctxV.data || ctxV.copyFrom;
  const isEdit = !!ctxV.id;
  const postable = state.accounts.filter((a) => a.is_postable && a.is_active);
  const label = (a) => `${a.code} ${a.name}`;
  const byLabel = new Map(postable.map((a) => [label(a), a]));
  const byCode = new Map(postable.map((a) => [a.code, a]));
  const dl = h('datalist', { id: 'acct-list' }, postable.map((a) => h('option', { value: label(a) })));

  const head = {
    voucher_type: h('select', {}, Object.entries(VTYPE).map(([k, l]) => h('option', { value: k, selected: k === (src?.voucher_type || 'transfer') }, l))),
    voucher_date: h('input', { type: 'date', value: isEdit ? src.voucher_date : today(), required: true }),
    description: h('input', { value: src?.description || '', maxlength: 300, required: true, placeholder: '例如：收 115 學年度第 1 學期學費' }),
    counterparty: h('input', { value: src?.counterparty || '', maxlength: 100, placeholder: '選填，可從客供商清單選', list: 'party-names' }),
    number: h('input', { value: isEdit ? (src.number || '') : '', maxlength: 30, placeholder: '空白＝核准時自動編號' }),
    attachments: h('input', { type: 'number', min: 0, max: 999, value: src?.attachments || '', placeholder: '0', inputmode: 'numeric' }),
  };
  const nameDl = h('datalist', { id: 'party-names' }, activeParties.map((p) => h('option', { value: p.full_name || p.short_name })));
  const lines = (src?.lines?.length ? src.lines : [{}, {}]).map((l) => {
    const acct = l.account_id ? postable.find((a) => a.id === l.account_id) || null : null;
    const party = l.party_id ? activeParties.find((p) => p.id === l.party_id) || null : null;
    return { acct, acctText: l.account_id ? (acct ? acct.code : `${l.code}（${l.account_name}，已停用）`) : '',
      party, partyText: l.party_id ? (party ? pLabel(party) : `${l.party_code} ${l.party_name}（已停用）`) : '',
      project: l.project_code || '', debit: l.debit || '', credit: l.credit || '', memo: l.memo || '' };
  });
  const tbody = h('tbody');
  const foot = h('tfoot');
  const err = h('p', { class: 'error', hidden: true });

  function totals() {
    return lines.reduce((t, l) => [t[0] + (parseMoney(l.debit) || 0), t[1] + (parseMoney(l.credit) || 0)], [0, 0]);
  }
  function drawFoot() {
    const [d, c] = totals(); const diff = d - c;
    foot.replaceChildren(h('tr', {}, h('td', { colspan: 5 }, '合計'),
      h('td', { class: 'num' }, money(d)), h('td', { class: 'num' }, money(c)),
      h('td', { colspan: 2, class: diff ? 'bad' : 'okc' }, diff ? `借貸差 ${money(Math.abs(diff))}` : (d ? '借貸平衡 ✓' : ''))));
  }
  function moneyInput(l, key, other) {
    return h('input', { class: 'num', inputmode: 'numeric', value: l[key] ? money(parseMoney(l[key])) : '', placeholder: '0',
      oninput: (e) => { l[key] = e.target.value; if (parseMoney(e.target.value)) { l[other] = ''; e.target.closest('tr').querySelector(`[data-k=${other}]`).value = ''; } drawFoot(); },
      onblur: (e) => { const n = parseMoney(e.target.value); if (Number.isFinite(n) && n) e.target.value = money(n); },
      'data-k': key });
  }
  function draw() {
    tbody.replaceChildren(...lines.map((l, i) => {
      const nameCell = h('td', { class: 'small acct-name' + (l.acct && NEEDS_PARTY(l.acct.code) ? ' needs' : '') }, l.acct ? l.acct.name : '');
      const partyIn = h('input', { list: 'party-list', value: l.partyText, placeholder: l.acct && NEEDS_PARTY(l.acct.code) ? '建議填寫' : '選填', class: l.partyText && !l.party ? 'invalid' : '',
        oninput: (e) => { l.partyText = e.target.value; l.party = findParty(e.target.value); e.target.classList.toggle('invalid', !!e.target.value && !l.party); },
        onchange: (e) => {
          if (l.party) { l.partyText = pLabel(l.party); e.target.value = l.partyText; if (!head.counterparty.value.trim()) head.counterparty.value = l.party.full_name || l.party.short_name; }
        } });
      const acctIn = h('input', { list: 'acct-list', value: l.acctText, placeholder: '代碼或名稱', class: l.acctText && !l.acct ? 'invalid' : '',
        oninput: (e) => { l.acctText = e.target.value; l.acct = byLabel.get(e.target.value) || byCode.get(e.target.value.trim()) || null; e.target.classList.toggle('invalid', !!e.target.value && !l.acct);
          nameCell.textContent = l.acct ? l.acct.name : ''; nameCell.classList.toggle('needs', !!l.acct && NEEDS_PARTY(l.acct.code)); partyIn.placeholder = l.acct && NEEDS_PARTY(l.acct.code) ? '建議填寫' : '選填'; },
        onchange: (e) => { if (l.acct) { l.acctText = l.acct.code; e.target.value = l.acctText; } } });
      return h('tr', {},
        h('td', { class: 'num muted' }, i + 1),
        h('td', { class: 'acct' }, acctIn), nameCell,
        h('td', {}, partyIn),
        h('td', {}, h('input', { list: 'proj-list', value: l.project, maxlength: 30, placeholder: '選填', oninput: (e) => { l.project = e.target.value; } })),
        h('td', {}, moneyInput(l, 'debit', 'credit')), h('td', {}, moneyInput(l, 'credit', 'debit')),
        h('td', {}, h('input', { value: l.memo, maxlength: 200, placeholder: '選填', oninput: (e) => { l.memo = e.target.value; } })),
        h('td', { class: 'center' }, lines.length > 2 ? h('button', { class: 'link', 'aria-label': '刪除這一行', onclick: () => { lines.splice(i, 1); draw(); } }, '✕') : null));
    }));
    drawFoot();
  }

  function payload() {
    for (const [i, l] of lines.entries()) {
      if (l.acctText && !l.acct) throw new Error(`第 ${i + 1} 行：找不到「${l.acctText}」，請從清單選擇明細科目`);
      if (l.partyText && !l.party) throw new Error(`第 ${i + 1} 行：找不到客供商「${l.partyText}」，請從清單選擇，或先到「客戶供應商」新增`);
      for (const k of ['debit', 'credit']) { const n = parseMoney(l[k]); if (!Number.isInteger(n) || n < 0) throw new Error(`第 ${i + 1} 行：金額請填整數（元）`); }
    }
    const used = lines.filter((l) => l.acct || l.party || parseMoney(l.debit) || parseMoney(l.credit));
    return {
      voucher_type: head.voucher_type.value, voucher_date: head.voucher_date.value,
      description: head.description.value.trim(), counterparty: head.counterparty.value.trim(),
      number: head.number.value.trim(), attachments: head.attachments.value.trim() === '' ? 0 : Number(head.attachments.value),
      lines: used.map((l) => ({ account_id: l.acct?.id, debit: parseMoney(l.debit), credit: parseMoney(l.credit), memo: l.memo.trim(),
        party_id: l.party?.id || null, project_code: l.project.trim() })),
    };
  }
  async function save(andSubmit) {
    err.hidden = true;
    try {
      const body = payload();
      const v = isEdit ? await api('PATCH', `/api/orgs/${state.orgId}/vouchers/${ctxV.id}`, body)
        : await api('POST', `/api/orgs/${state.orgId}/vouchers`, body);
      if (andSubmit) {
        try { await api('POST', `/api/orgs/${state.orgId}/vouchers/${v.id}/submit`, {}); toast('已儲存並送審'); }
        catch (e2) { state.voucher = { mode: 'edit', id: v.id, data: v }; render(); toast('已存成草稿，但還不能送審：' + e2.message, true); return; }
      } else toast('草稿已儲存');
      state.voucher = { id: v.id }; render();
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  }
  const field = (lbl, el, cls = '') => h('label', { class: 'field ' + cls }, h('span', {}, lbl), el);
  draw();
  return h('section', {},
    h('div', { class: 'page-head' }, h('button', { class: 'link back', onclick: () => { state.voucher = isEdit ? { id: ctxV.id } : null; render(); } }, '← 取消'),
      h('h2', {}, isEdit ? '修改傳票草稿' : ctxV.copyFrom ? '新增傳票（複製）' : '新增傳票')),
    h('div', { class: 'card' },
      h('div', { class: 'v-form v-form4' }, field('傳票種類', head.voucher_type), field('日期', head.voucher_date),
        field('傳票號碼', head.number), field('附件張數', head.attachments),
        field('摘要', head.description, 'wide'), field('收付款對象', head.counterparty, 'wide')),
      dl, pdl, projDl, nameDl,
      h('div', { class: 'table-wrap flat' }, h('table', { class: 'grid lines vlines' },
        h('colgroup', {}, h('col', { style: 'width:40px' }), h('col', { style: 'width:110px' }), h('col', { style: 'width:130px' }), h('col', { style: 'width:190px' }),
          h('col', { style: 'width:100px' }), h('col', { style: 'width:120px' }), h('col', { style: 'width:120px' }), h('col'), h('col', { style: 'width:36px' })),
        h('thead', {}, h('tr', {}, ['序號', '會計科目', '項目名稱', '客供商', '專案', h('span', { class: 'num' }, '借方金額'), h('span', { class: 'num' }, '貸方金額'), '摘要', ''].map((t) => h('th', {}, t)))),
        tbody, foot)),
      h('button', { class: 'link add-line', onclick: () => { lines.push({ acct: null, acctText: '', party: null, partyText: '', project: '', debit: '', credit: '', memo: '' }); draw(); } }, '＋ 加一行'),
      err,
      h('div', { class: 'v-actions' },
        h('button', { class: 'btn', onclick: () => save(false) }, '儲存草稿'),
        h('button', { class: 'btn primary', onclick: () => save(true) }, '儲存並送審')),
      h('details', { class: 'help' }, h('summary', {}, '各欄位怎麼填？'), h('ul', {},
        h('li', {}, h('b', {}, '傳票號碼：'), '通常留空，主管核准過帳時系統依「學年度-種類-流水號」自動編號（例如 115-支-00012）。要沿用紙本或原系統的號碼時才自己填，不能和其他傳票重複。'),
        h('li', {}, h('b', {}, '附件張數：'), '這張傳票後面附了幾張原始憑證（發票、收據、簽呈等），方便日後查核。'),
        h('li', {}, h('b', {}, '會計科目／項目名稱：'), '輸入科目代碼或名稱後從清單選，只能選明細科目，名稱會自動帶出。'),
        h('li', {}, h('b', {}, '客供商：'), '這筆錢是跟哪個廠商、客戶或個人往來。應收、應付、預收、預付、保證金這類往來科目建議一定要填，之後才查得到是欠誰或誰欠學校。'),
        h('li', {}, h('b', {}, '專案：'), '用來追蹤某個計畫或補助款（例如教育部補助計畫）的收支。可以自己取代號，之前用過的代號會出現在清單裡。'),
        h('li', {}, h('b', {}, '借方／貸方金額：'), '每一行只能填一邊，以元為單位。整張傳票的借方合計必須等於貸方合計。'))),
      h('p', { class: 'muted small' }, '草稿可以先存不平衡的分錄，送審時必須借貸平衡；送審後要等主管核准，核准後才會入帳。')));
}

// ---------- 報表 ----------
const RTABS = [['trial', '試算表'], ['ledger', '總分類帳'], ['journal', '日記帳'], ['bs', '資產負債表'], ['is', '綜合損益表'], ['cf', '現金流量表'], ['eq', '權益變動表']];
const FS_KINDS = new Set(['bs', 'is', 'cf', 'eq']);
const sideAmt = (n) => [n > 0 ? money(n) : '', n < 0 ? money(-n) : ''];
const balText = (n) => (n ? `${money(Math.abs(n))} ${n > 0 ? '借' : '貸'}` : '0');

async function viewReports() {
  const r = state.report ||= { kind: 'trial', showControl: true, hideZero: true };
  if (!state.fys || state.fys.org !== state.orgId) {
    state.fys = { org: state.orgId, ...(await api('GET', `/api/orgs/${state.orgId}/reports/fiscal-years`)) };
    const cur = state.fys.years.find((y) => y.fiscal_year === state.fys.current);
    r.fy = cur.fiscal_year; r.from = cur.from; r.to = cur.to < state.fys.today ? cur.to : state.fys.today;
  }
  if (r.pending) {
    // 從匯入結果跳過來：直接看匯入那一學年度
    const y = state.fys.years.find((x) => x.from <= r.pending.to && r.pending.to <= x.to);
    if (y) { r.fy = y.fiscal_year; r.from = r.pending.from >= y.from ? r.pending.from : y.from; r.to = r.pending.to; }
    delete r.pending;
  }
  state.accounts = await api('GET', `/api/orgs/${state.orgId}/accounts`);
  const org = state.me.orgs.find((o) => o.id === state.orgId);
  const fySel = h('select', { onchange: (e) => {
    const y = state.fys.years.find((x) => String(x.fiscal_year) === e.target.value);
    r.fy = y.fiscal_year; r.from = y.from; r.to = y.to < state.fys.today || y.from > state.fys.today ? y.to : state.fys.today; render();
  } }, state.fys.years.map((y) => h('option', { value: y.fiscal_year, selected: y.fiscal_year === r.fy }, `${y.fiscal_year} 學年度`)));
  const fromIn = h('input', { type: 'date', value: r.from });
  const toIn = h('input', { type: 'date', value: r.to });
  const label = (a) => `${a.code} ${a.name}`;
  const acctIn = h('input', { list: 'rep-acct', placeholder: '輸入代碼或名稱', value: r.accountId ? label(state.accounts.find((a) => a.id === r.accountId) || { code: '', name: '' }) : '' });
  const dl = h('datalist', { id: 'rep-acct' }, state.accounts.map((a) => h('option', { value: label(a) })));
  const run = () => {
    r.from = fromIn.value; r.to = toIn.value;
    if (r.kind === 'ledger') {
      const v = acctIn.value.trim();
      const a = state.accounts.find((x) => label(x) === v || x.code === v);
      if (!a) return toast('請從清單選擇科目', true);
      r.accountId = a.id;
    }
    render();
  };
  const controls = h('div', { class: 'toolbar no-print' },
    h('label', { class: 'mini' }, h('span', {}, '學年度'), fySel),
    h('label', { class: 'mini' }, h('span', {}, '從'), fromIn),
    h('label', { class: 'mini' }, h('span', {}, '到'), toIn),
    r.kind === 'ledger' ? h('label', { class: 'mini grow' }, h('span', {}, '科目'), acctIn, dl) : null,
    h('button', { class: 'btn primary', onclick: run }, '查詢'),
    h('div', { class: 'spacer' }),
    h('button', { class: 'btn ghost', onclick: () => window.print() }, '列印'));

  let body;
  try {
    body = r.kind === 'trial' ? await reportTrial(r) : r.kind === 'ledger' ? await reportLedger(r) : r.kind === 'journal' ? await reportJournal(r) : await reportStatement(r);
  } catch (err) { body = h('p', { class: 'error' }, err.message); }
  const title = RTABS.find((t) => t[0] === r.kind)[1];
  return h('section', { class: 'report' },
    h('div', { class: 'page-head no-print' }, h('h2', {}, '報表'),
      h('div', { class: 'seg' }, RTABS.map(([k, l]) => h('button', { class: k === r.kind ? 'on' : '', onclick: () => { r.kind = k; render(); } }, l)))),
    controls,
    h('div', { class: 'print-head' },
      h('div', { class: 'ph-school' }, org?.name || ''),
      h('div', { class: 'ph-title' }, title),
      h('div', { class: 'ph-range' }, r.kind === 'bs' ? `${r.to}（期初比較：${prevDay(r.from)}）　單位：新臺幣元` : `${r.from} 至 ${r.to}　（${r.fy} 學年度）　單位：新臺幣元`)),
    body,
    h('div', { class: 'print-foot' }, `列印時間：${new Date().toLocaleString('zh-TW', { hour12: false })}　列印人：${state.me.user.email}`));
}

async function reportTrial(r) {
  const d = await api('GET', `/api/orgs/${state.orgId}/reports/trial-balance?from=${r.from}&to=${r.to}`);
  const rows = d.rows.filter((x) => (r.showControl || x.is_postable) && (!r.hideZero || x.opening || x.debit || x.credit || x.closing));
  const opts = h('div', { class: 'toolbar no-print' },
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: r.showControl, onchange: (e) => { r.showControl = e.target.checked; render(); } }), h('span', {}, '顯示各層小計')),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: r.hideZero, onchange: (e) => { r.hideZero = e.target.checked; render(); } }), h('span', {}, '隱藏沒有金額的科目')),
    h('div', { class: 'spacer' }),
    d.balanced ? h('span', { class: 'pill ok' }, '借貸平衡 ✓') : h('span', { class: 'pill off' }, '借貸不平衡，請聯絡系統管理員'));
  const t = d.totals;
  const openLedger = (x) => { if (!x.id) return; r.kind = 'ledger'; r.accountId = x.id; render(); };
  return h('div', {}, opts, h('div', { class: 'table-wrap' }, h('table', { class: 'grid report-table click' },
    h('thead', {},
      h('tr', {}, h('th', { rowspan: 2 }, '代碼'), h('th', { rowspan: 2 }, '科目'), h('th', { colspan: 2, class: 'cg' }, '期初餘額'), h('th', { colspan: 2, class: 'cg' }, '本期發生額'), h('th', { colspan: 2, class: 'cg' }, '期末餘額')),
      h('tr', {}, ['借方', '貸方', '借方', '貸方', '借方', '貸方'].map((x) => h('th', { class: 'num' }, x)))),
    h('tbody', {}, rows.map((x) => h('tr', { class: (x.is_postable ? '' : 'sub ') + (x.level === 1 ? 'lvl1' : ''), onclick: () => openLedger(x), title: x.id ? '點一下看這個科目的總分類帳' : '' },
      h('td', { class: 'code' }, h('span', { style: `padding-left:${r.showControl ? (x.level - 1) * 12 : 0}px` }, x.code)),
      h('td', {}, x.name, x.is_active === 0 ? h('span', { class: 'pill tiny' }, '已停用') : null),
      ...sideAmt(x.opening).map((v) => h('td', { class: 'num' }, v)),
      h('td', { class: 'num' }, x.debit ? money(x.debit) : ''), h('td', { class: 'num' }, x.credit ? money(x.credit) : ''),
      ...sideAmt(x.closing).map((v) => h('td', { class: 'num' }, v))))),
    h('tfoot', {}, h('tr', {}, h('td', { colspan: 2 }, '合計（明細科目）'),
      ...[t.opening_debit, t.opening_credit, t.debit, t.credit, t.closing_debit, t.closing_credit].map((v) => h('td', { class: 'num' }, money(v))))))),
  rows.some((x) => x.is_virtual) ? h('p', { class: 'muted small' }, '「累計餘絀（以前學年度，尚未結轉）」是以前學年度收益減費用的差額。年度結帳功能完成後，會正式結轉到淨值科目。') : null);
}

async function reportLedger(r) {
  if (!r.accountId) return h('div', { class: 'empty' }, h('h2', {}, '請選擇科目'), h('p', { class: 'muted' }, '在上方「科目」欄位輸入代碼或名稱，從清單選一個科目後按「查詢」。也可以在試算表點任一科目直接跳過來。'));
  const d = await api('GET', `/api/orgs/${state.orgId}/reports/ledger?account_id=${r.accountId}&from=${r.from}&to=${r.to}`);
  const multi = !d.account.is_postable;
  const goV = (id) => { state.tab = 'vouchers'; state.voucher = { id }; render(); };
  return h('div', {},
    h('h3', { class: 'ledger-title' }, h('span', { class: 'code' }, d.account.code), ' ', d.account.name, multi ? h('span', { class: 'muted small' }, '（含所有子科目）') : null),
    h('div', { class: 'table-wrap' }, h('table', { class: 'grid report-table' },
      h('thead', {}, h('tr', {}, ['日期', '傳票號碼', multi ? '科目' : null, '摘要', '借方', '貸方', '餘額'].filter(Boolean).map((x, i, a) => h('th', { class: i >= a.length - 3 ? 'num' : '' }, x)))),
      h('tbody', {},
        h('tr', { class: 'sub' }, h('td', {}, d.from), h('td', {}), multi ? h('td', {}) : null, h('td', {}, '期初餘額'), h('td', {}), h('td', {}), h('td', { class: 'num' }, balText(d.opening))),
        d.entries.map((e) => h('tr', {},
          h('td', { class: 'nowrap' }, e.entry_date),
          h('td', { class: 'code' }, h('button', { class: 'link', onclick: () => goV(e.voucher_id) }, e.number)),
          multi ? h('td', { class: 'nowrap' }, `${e.code} ${e.account_name}`) : null,
          h('td', {}, e.memo && e.memo !== e.description ? `${e.description}－${e.memo}` : e.description,
            e.party_name || e.project_code ? h('div', { class: 'muted small' }, [e.party_name ? `客供商：${e.party_code} ${e.party_name}` : null, e.project_code ? `專案：${e.project_code}` : null].filter(Boolean).join('　')) : null),
          h('td', { class: 'num' }, e.debit ? money(e.debit) : ''), h('td', { class: 'num' }, e.credit ? money(e.credit) : ''),
          h('td', { class: 'num' }, balText(e.balance))))),
      h('tfoot', {}, h('tr', {}, h('td', { colspan: multi ? 4 : 3 }, `本期合計（${d.entries.length} 筆）`),
        h('td', { class: 'num' }, money(d.debit)), h('td', { class: 'num' }, money(d.credit)), h('td', { class: 'num' }, balText(d.closing)))))),
    !d.entries.length ? h('p', { class: 'muted pad' }, '這段期間沒有交易') : null);
}

async function reportJournal(r) {
  const d = await api('GET', `/api/orgs/${state.orgId}/reports/journal?from=${r.from}&to=${r.to}`);
  if (!d.vouchers.length) return h('div', { class: 'empty' }, h('h2', {}, '這段期間沒有已過帳的傳票'));
  const goV = (id) => { state.tab = 'vouchers'; state.voucher = { id }; render(); };
  return h('div', { class: 'table-wrap' }, h('table', { class: 'grid report-table journal' },
    h('thead', {}, h('tr', {}, ['日期', '傳票號碼', '科目', '摘要', '借方', '貸方'].map((x, i) => h('th', { class: i >= 4 ? 'num' : '' }, x)))),
    d.vouchers.map((v) => h('tbody', { class: 'jv' },
      v.lines.map((l, i) => h('tr', {},
        h('td', { class: 'nowrap' }, i ? '' : v.voucher_date),
        h('td', { class: 'code' }, i ? '' : h('button', { class: 'link', onclick: () => goV(v.id) }, v.number)),
        h('td', { class: 'nowrap' + (l.credit ? ' cr' : '') }, `${l.code} ${l.account_name}`),
        h('td', {}, i ? (l.memo && l.memo !== v.description ? l.memo : '') : [v.description, v.status === 'reversed' ? h('span', { class: 'pill tiny' }, '已沖銷') : null, l.memo && l.memo !== v.description ? `－${l.memo}` : null]),
        h('td', { class: 'num' }, l.debit ? money(l.debit) : ''), h('td', { class: 'num' }, l.credit ? money(l.credit) : ''))))),
    h('tfoot', {}, h('tr', {}, h('td', { colspan: 4 }, `合計（${d.vouchers.length} 張傳票）`), h('td', { class: 'num' }, money(d.debit)), h('td', { class: 'num' }, money(d.credit))))));
}

// ---------- 四大財務報表 ----------
const prevDay = (s) => new Date(Date.parse(s + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
const amt = (n) => (n < 0 ? `(${money(-n)})` : money(n)); // 負數用括號表示，財報慣例
const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(2)}%`);
const times = (x) => (x == null ? '—' : `${x.toFixed(2)} 倍`);

async function loadStatements(r) {
  const key = `${state.orgId}|${r.from}|${r.to}`;
  if (r.fs?.key !== key) r.fs = { key, data: await api('GET', `/api/orgs/${state.orgId}/reports/financial-statements?from=${r.from}&to=${r.to}`) };
  return r.fs.data;
}

function fsTable(head, rows) {
  return h('div', { class: 'table-wrap' }, h('table', { class: 'grid report-table fs' },
    h('thead', {}, h('tr', {}, head.map((x, i) => h('th', { class: i ? 'num' : '' }, x)))),
    h('tbody', {}, rows)));
}
// kind: 'head'（區段標題）、'line'（科目）、'sub'（小計）、'total'（合計）、'grand'（最終結果）
function fsRow(kind, label, values, code) {
  return h('tr', { class: `fs-${kind}` },
    h('td', { class: 'fs-label' }, code ? h('span', { class: 'code' }, code + ' ') : null, label),
    values.map((v) => h('td', { class: 'num' }, v == null ? '' : amt(v))));
}
function ratioCards(items) {
  return h('div', { class: 'fs-ratios' }, items.map(([label, value, hint]) => h('div', { class: 'fs-ratio' },
    h('div', { class: 'muted small' }, label), h('div', { class: 'fs-ratio-v' }, value), hint ? h('div', { class: 'muted small' }, hint) : null)));
}
function checksBox(d) {
  return h('div', { class: 'fs-checks' }, h('h3', { class: 'sub' }, '四大報表勾稽'),
    h('ul', {}, d.checks.map((c) => h('li', { class: c.ok ? 'ok' : 'bad' }, c.ok ? '✓ ' : '✗ ', c.label))),
    d.checks.every((c) => c.ok) ? null : h('p', { class: 'error' }, '有勾稽不符，請聯絡系統管理員。'));
}
const goTab = (r, k) => h('button', { class: 'link', onclick: () => { r.kind = k; render(); } }, RTABS.find((t) => t[0] === k)[1]);

async function reportStatement(r) {
  const d = await loadStatements(r);
  const body = r.kind === 'bs' ? stmtBalance(d, r) : r.kind === 'is' ? stmtIncome(d, r) : r.kind === 'cf' ? stmtCash(d, r) : stmtEquity(d, r);
  return h('div', {}, body, checksBox(d));
}

function stmtBalance(d, r) {
  const { opening: o, closing: c } = d.balance_sheet;
  // 期末、期初兩欄並列：用代碼對齊
  const pair = (cat) => {
    const groups = new Map();
    for (const [i, side] of [[0, c], [1, o]]) for (const g of side[cat].groups) {
      const G = groups.get(g.code + g.name) || { code: g.code, name: g.name, total: [0, 0], lines: new Map() };
      G.total[i] = g.total;
      for (const l of g.lines) { const k = l.virtual ? 'v' + l.name : l.code; const L = G.lines.get(k) || { ...l, v: [0, 0] }; L.v[i] = l.amount; G.lines.set(k, L); }
      groups.set(g.code + g.name, G);
    }
    return [...groups.values()].sort((x, y) => x.code.localeCompare(y.code)).flatMap((g) => [
      fsRow('head', g.name, [null, null], g.code),
      ...[...g.lines.values()].map((l) => fsRow('line', l.name, l.v, l.code)),
      fsRow('sub', `${g.name}合計`, g.total)]);
  };
  const head = ['會計項目', `期末 ${c.date}`, `期初 ${o.date}`];
  return h('div', {},
    h('p', { class: 'muted small no-print' }, '特定日期的財務狀況快照：資產 ＝ 負債 ＋ 淨值（權益）。學校的「淨值」相當於公司的股東權益。'),
    ratioCards([
      ['流動比率（流動資產 ÷ 流動負債）', times(c.ratios.current_ratio), '短期償債能力，通常 > 1.5 倍較安全'],
      ['負債比率（負債 ÷ 資產）', pct(c.ratios.debt_ratio), '越低代表財務結構越穩健'],
      ['淨值比率（淨值 ÷ 資產）', pct(c.ratios.equity_ratio), ''],
      ['資產 ＝ 負債 ＋ 淨值', c.balanced ? '平衡 ✓' : '不平衡 ✗', `${money(c.asset.total)} ＝ ${money(c.liability.total)} ＋ ${money(c.equity.total)}`],
    ]),
    fsTable(head, [
      fsRow('total', '資產', [null, null]), ...pair('asset'), fsRow('grand', '資產總計', [c.asset.total, o.asset.total]),
      fsRow('total', '負債', [null, null]), ...pair('liability'), fsRow('grand', '負債總計', [c.liability.total, o.liability.total]),
      fsRow('total', '淨值（權益）', [null, null]), ...pair('equity'), fsRow('grand', '淨值（權益）總計', [c.equity.total, o.equity.total]),
      fsRow('grand', '負債及淨值總計', [c.liabilities_and_equity, o.liabilities_and_equity])]),
    h('p', { class: 'muted small' }, '年度結帳功能完成前，收益減費用的差額以「學年度餘絀（尚未結轉）」列在累積餘絀，金額就是', goTab(r, 'is'), '的本期餘絀累計。'));
}

function stmtIncome(d, r) {
  const s = d.income_statement;
  const section = (title, x, totalLabel) => x.lines.length
    ? [fsRow('head', title, [null]), ...x.lines.map((l) => fsRow('line', l.name, [l.amount], l.code)), fsRow('sub', totalLabel, [x.total])]
    : [fsRow('sub', totalLabel, [0])];
  return h('div', {},
    h('p', { class: 'muted small no-print' }, '一段期間的經營成果：營業收入 − 營業成本 − 營業費用 ± 業外收支 − 所得稅 ＝ 本期餘絀（淨利或淨損）。'),
    ratioCards([
      ['毛利率（毛利 ÷ 營業收入）', pct(s.ratios.gross_margin), ''],
      ['營業利益率', pct(s.ratios.operating_margin), '本業的經營效率'],
      ['淨利率（本期餘絀 ÷ 營業收入）', pct(s.ratios.net_margin), ''],
      ['本期餘絀', amt(s.net_income), s.net_income >= 0 ? '賸餘（淨利）' : '短絀（淨損）'],
    ]),
    fsTable(['會計項目', `${d.from} 至 ${d.to}`], [
      ...section('營業收入', s.revenue, '營業收入合計'),
      ...section('營業成本（教學、獎助與各項活動成本）', s.cost, '營業成本合計'),
      fsRow('total', '營業毛利（毛損）', [s.gross_profit]),
      ...section('營業費用（行政管理）', s.opex, '營業費用合計'),
      fsRow('total', '營業利益（損失）', [s.operating_income]),
      ...section('營業外收入', s.other_income, '營業外收入合計'),
      ...section('營業外支出', s.other_expense, '營業外支出合計'),
      fsRow('total', '稅前餘絀', [s.pre_tax_income]),
      fsRow('line', '所得稅費用', [s.tax.total]),
      fsRow('grand', '本期餘絀（淨利／淨損）', [s.net_income]),
      fsRow('line', '其他綜合損益', [s.other_comprehensive_income]),
      fsRow('grand', '本期綜合餘絀總額', [s.comprehensive_income])]),
    h('p', { class: 'muted small' }, '分類方式：41～45 為營業收入、46～47 為營業外收入；52～56 為營業成本、51 為營業費用、57～58 為營業外支出；名稱含「所得稅」的費用科目列為所得稅。學校自訂的子科目跟著上層科目分類。本期餘絀會轉入', goTab(r, 'eq'), '的累積餘絀。'));
}

function stmtCash(d, r) {
  const c = d.cash_flow;
  const section = (title, x, totalLabel) => [fsRow('head', title, [null]), ...x.lines.map((l) => fsRow('line', l.name, [l.amount], l.code)), fsRow('sub', totalLabel, [x.total])];
  return h('div', {},
    h('p', { class: 'muted small no-print' }, '一段期間的現金來源與去向（間接法）：從本期餘絀出發，調整不影響現金的項目，看帳面獲利有沒有真實現金支撐。'),
    ratioCards([
      ['營業活動淨現金流', amt(c.operating.total), '本業的造血能力'],
      ['營業現金流 ÷ 本期餘絀', times(c.ratios.cash_to_income), '> 1 代表獲利有現金支撐'],
      ['自由現金流（營業 ＋ 投資）', amt(c.operating.total + c.investing.total), ''],
      ['本期現金淨增減', amt(c.net_change), ''],
    ]),
    fsTable(['項目', `${d.from} 至 ${d.to}`], [
      ...section('營業活動之現金流量', c.operating, '營業活動之淨現金流入（流出）'),
      ...section('投資活動之現金流量', c.investing, '投資活動之淨現金流入（流出）'),
      ...section('籌資活動之現金流量', c.financing, '籌資活動之淨現金流入（流出）'),
      fsRow('total', '本期現金及約當現金淨增加（減少）', [c.net_change]),
      fsRow('line', `期初現金及約當現金餘額（${d.open_date}）`, [c.opening_cash]),
      fsRow('grand', `期末現金及約當現金餘額（${d.to}）`, [c.closing_cash])]),
    h('p', { class: 'muted small' }, '現金及約當現金 ＝ 1101 現金 ＋ 1102 銀行存款（含子科目）。期末餘額和', goTab(r, 'bs'), '一致。投資活動：短期投資、長期投資、不動產廠房設備、無形資產、存出保證金；籌資活動：借款、存入保證金、基金與公積增減。'));
}

function stmtEquity(d, r) {
  const e = d.equity_changes;
  const head = ['項目', ...e.columns.map((c) => `${c.label}（${c.note}）`), '淨值合計'];
  return h('div', {},
    h('p', { class: 'muted small no-print' }, '一段期間淨值（權益）各組成項目的增減原因，連結', goTab(r, 'is'), '的本期餘絀與', goTab(r, 'bs'), '的淨值。'),
    fsTable(head, e.rows.map((row) => fsRow(row.key === 'opening' || row.key === 'closing' ? 'grand' : 'line', row.label,
      [...e.columns.map((c) => row.values[c.key]), row.total]))),
    h('p', { class: 'muted small' }, '累積餘絀包含年度結帳前尚未結轉的收支差額。自行開傳票把收支結轉到累積餘絀時，會列在「本期增加」，同時本期餘絀減少相同金額，期末餘額不變。'));
}

// ---------- 從原系統匯入 ----------
const CHUNK_LINES = 1500;
const ACTION_LABEL = { create: ['新增', 'ok'], exists: ['沿用', ''], rename: ['沿用並改名', 'warn'] };

async function viewImport() {
  if (state.coa?.result) return coaResult(state.coa);
  if (state.coa?.plan) return coaPreview(state.coa);
  const st = state.imp ||= {};
  if (st.result) return importResult(st);
  if (st.parsed) return importPreview(st);
  const hist = await api('GET', `/api/orgs/${state.orgId}/imports`);
  const input = h('input', { type: 'file', accept: '.xlsx', hidden: true, onchange: (e) => e.target.files[0] && readFile(e.target.files[0]) });
  const status = h('p', { class: 'muted', hidden: true });
  async function readFile(file) {
    status.hidden = false; status.className = 'muted'; status.textContent = `正在讀取 ${file.name}…`;
    try {
      const [{ readXlsx }, { parseLedger }] = await Promise.all([import('./xlsx.js'), import('./gl-import.js')]);
      const parsed = parseLedger(await readXlsx(await file.arrayBuffer()));
      if (!parsed.accounts.length) throw new Error(parsed.problems[0] || '檔案裡找不到總分類帳的資料');
      Object.assign(st, { fileName: file.name, parsed, skipClosing: true, rename: true, typeMap: {} });
      await replan(st);
      render();
    } catch (err) { status.className = 'error'; status.textContent = err.message; }
  }
  const drop = h('div', { class: 'drop', tabindex: 0, onclick: () => input.click(), onkeydown: (e) => { if (e.key === 'Enter') input.click(); },
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); }, ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) readFile(f); } },
  h('div', { class: 'drop-icon' }, '⤓'), h('b', {}, '把原系統匯出的總分類帳 Excel 拖到這裡'), h('span', { class: 'muted' }, '或點一下選擇檔案（.xlsx）'), input);
  const STATUS = { committed: ['已匯入', 'ok'], rolled_back: ['已復原', 'off'] };
  return h('section', {},
    h('div', { class: 'page-head' }, h('h2', {}, '資料匯入')),
    coaCard(),
    h('h3', { class: 'sub' }, '匯入原系統的總分類帳'),
    h('div', { class: 'card import-intro' },
      h('p', {}, '匯入原會計系統的總分類帳後，系統會自動：'),
      h('ol', {},
        h('li', {}, h('b', {}, '建立科目：'), '依原系統的科目代碼，放到新系統對應的上層科目底下（例如 1102101 放在 1102 銀行存款底下）'),
        h('li', {}, h('b', {}, '開帳：'), '把原系統的「上期結餘」做成一張期初開帳傳票'),
        h('li', {}, h('b', {}, '匯入傳票：'), '依傳票號碼把分錄組回完整的傳票，直接成為已過帳傳票，保留原系統的號碼'),
        h('li', {}, h('b', {}, '核對：'), '匯入後逐一比對每個科目的餘額是否和原系統一致')),
      h('p', { class: 'muted small' }, '檔案只會在你的瀏覽器裡讀取，確認之前不會寫入任何資料。請匯出「全部科目」的總分類帳，只有部分科目的話，傳票會借貸不平衡而無法匯入。'),
      drop, status),
    hist.length ? [h('h3', { class: 'sub' }, '匯入紀錄'), h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, ['匯入時間', '檔案', '資料期間', h('span', { class: 'num' }, '傳票'), '核對', '問題', '狀態', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, hist.map((b) => {
        const r = b.result || {};
        return h('tr', {},
          h('td', { class: 'nowrap' }, fmtTime(b.committed_at || b.created_at), h('div', { class: 'muted small' }, b.created_by_email.split('@')[0])),
          h('td', {}, b.source_name || '—', b.source_kind === 'coa' ? h('span', { class: 'pill tiny' }, '會計科目 Excel') : b.mode === 'accounts' ? h('span', { class: 'pill tiny' }, '只建立科目') : null),
          h('td', { class: 'nowrap' }, b.period_from ? `${b.period_from} ～ ${b.period_to}` : '—'),
          h('td', { class: 'num' }, b.mode === 'full' ? money(r.vouchers) : `${r.accounts_created || 0} 個科目`),
          h('td', {}, r.verify ? (r.verify.matched === r.verify.checked ? h('span', { class: 'okc' }, `✓ ${r.verify.checked} 個科目一致`) : h('span', { class: 'bad' }, `${r.verify.checked - r.verify.matched} 個科目不一致`)) : ''),
          h('td', { class: 'nowrap' }, b.issue_count ? h('button', { class: 'link', title: '匯出這次匯入的問題報告（Excel）', onclick: async (e) => {
            e.target.disabled = true; e.target.classList.add('busy');
            try {
              const rep = await api('GET', `/api/orgs/${state.orgId}/imports/${b.id}/report`);
              if (rep.source_kind === 'coa') {
                await downloadCoaReport(rep, { source: rep.source_name, status: `已匯入（${fmtTime(rep.committed_at)}）`, autoParents: r.auto_parents });
                return;
              }
              const { sortIssues } = await import('./gl-import.js');
              await downloadReport({ issues: sortIssues(rep.issues), lines: rep.lines, truncated: rep.truncated },
                { source: rep.source_name, period: rep.period_from ? { from: rep.period_from, to: rep.period_to } : null, status: `${b.status === 'rolled_back' ? '已復原' : '已匯入'}（${fmtTime(rep.committed_at)}）` });
            } catch (err) { toast(err.message, true); } finally { e.target.disabled = false; e.target.classList.remove('busy'); }
          } }, `⤓ ${b.source_kind === 'coa' ? (r.accounts_failed || r.skipped_exists ? `${money((r.accounts_failed || 0) + (r.skipped_exists || 0))} 列未匯入` : '匯入報告') : r.skipped_problem ? `${money(r.skipped_problem)} 張未匯入` : '問題報告'}`) : h('span', { class: 'muted' }, '—')),
          h('td', {}, h('span', { class: 'pill ' + STATUS[b.status][1] }, STATUS[b.status][0]), b.rolled_back_at ? h('div', { class: 'muted small' }, fmtTime(b.rolled_back_at)) : null),
          h('td', { class: 'actions' }, b.can_rollback ? h('button', { class: 'link', onclick: () => dialog('復原這次匯入', [
            { name: '_n', type: 'static', label: '說明', value: `會刪除這次匯入的 ${money(r.vouchers)} 張傳票和它們的總分類帳分錄（科目會保留）。只有最近一次匯入、而且裡面的傳票都沒被沖銷時才能復原。` },
            { name: 'reason', label: '復原原因', required: true },
          ], async (v) => { const x = await api('POST', `/api/orgs/${state.orgId}/imports/${b.id}/rollback`, v); toast(`已復原，刪除 ${money(x.deleted_vouchers)} 張傳票`); state.fys = null; render(); }, '確定復原') }, '復原') : null));
      }))))] : null);
}

async function replan(st) {
  const p = st.parsed;
  st.plan = await api('POST', `/api/orgs/${state.orgId}/imports/plan`, {
    accounts: p.accounts.map((a) => ({ code: a.code, name: a.name, has_lines: a.line_count > 0 && !a.summary, summary: a.summary })),
    numbers: p.vouchers.map((v) => v.number), rename_to_file: st.rename,
  });
}

// 問題報告：匯出 Excel
const orgName = () => { const o = state.me?.orgs?.find((x) => x.id === state.orgId); return o?.name || ''; };
async function downloadReport(report, meta) {
  const [{ writeXlsx }, { reportSheets }] = await Promise.all([import('./xlsx-write.js'), import('./gl-import.js')]);
  const bytes = writeXlsx(reportSheets(report, { school: orgName(), ...meta }));
  const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const base = String(meta.source || '匯入').replace(/\.xlsx$/i, '').replace(/[\\/:*?"<>|#%]/g, '_');
  const d = new Date(); const stamp = `${d.getFullYear() - 1911}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const a = h('a', { href: URL.createObjectURL(blob), download: `${base}_匯入問題報告_${stamp}.xlsx` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const LEVEL = { skip: ['未匯入', 'off'], warn: ['已匯入，請核對', 'warn'] };
const ISSUE_PREVIEW = 100;
function issueTable(issues) {
  return h('div', { class: 'table-wrap issues-wrap' }, h('table', { class: 'grid issues' },
    h('thead', {}, h('tr', {}, ['處理結果', '問題類別', '科目', '傳票', h('span', { class: 'num' }, '借方'), h('span', { class: 'num' }, '貸方'), '問題說明', '備註（處理建議）'].map((t) => h('th', {}, t)))),
    h('tbody', {}, issues.slice(0, ISSUE_PREVIEW).map((x) => h('tr', {},
      h('td', { class: 'nowrap' }, h('span', { class: 'pill ' + (LEVEL[x.level]?.[1] || '') }, LEVEL[x.level]?.[0] || x.level)),
      h('td', { class: 'nowrap' }, x.category),
      h('td', { class: 'small' }, x.code ? h('span', { class: 'code' }, x.code) : '', x.name ? h('div', { class: 'muted' }, x.name) : null),
      h('td', { class: 'small nowrap' }, x.number || '', x.date ? h('div', { class: 'muted' }, /^\d{4}-/.test(x.date) ? rocDateText(x.date) : x.date) : null),
      h('td', { class: 'num' }, x.debit ? money(x.debit) : ''), h('td', { class: 'num' }, x.credit ? money(x.credit) : ''),
      h('td', { class: 'small' }, x.detail, x.where ? h('div', { class: 'muted' }, `原檔：${x.where}`) : null),
      h('td', { class: 'small muted' }, x.hint))))),
    issues.length > ISSUE_PREVIEW ? h('p', { class: 'muted small pad' }, `只顯示前 ${ISSUE_PREVIEW} 筆，共 ${money(issues.length)} 筆，完整內容請匯出 Excel。`) : null);
}
function reportCard(issues, onExport, intro) {
  const skip = issues.filter((x) => x.level === 'skip').length, warn = issues.length - skip;
  const btn = h('button', { class: 'btn', onclick: async () => {
    btn.disabled = true; btn.classList.add('busy');
    try { await onExport(); } catch (err) { toast(err.message || '匯出失敗', true); } finally { btn.disabled = false; btn.classList.remove('busy'); }
  } }, '⤓ 匯出問題報告（Excel）');
  return [
    h('div', { class: 'page-head report-head' }, h('h3', { class: 'sub' }, `問題報告（未匯入 ${money(skip)} 筆${warn ? `、請核對 ${money(warn)} 筆` : ''}）`), btn),
    intro ? h('p', { class: 'muted small' }, intro) : null,
    issueTable(issues),
  ];
}

async function importPreview(st) {
  const { finalize, classify } = await import('./gl-import.js');
  const p = st.parsed; const pl = st.plan;
  const fin = finalize(p, { skipClosing: st.skipClosing, typeMap: st.typeMap });
  const cls = classify(p, fin, pl, pl.duplicates);
  const dup = new Set(pl.duplicates);
  const itemBy = Object.fromEntries(pl.items.map((x) => [x.code, x]));
  const plOpen = p.period && p.accounts.some((a) => a.opening && ['revenue', 'expense'].includes(itemBy[a.code]?.category));
  const fatal = p.problems.length > 0; // 整份檔案讀不了，才完全不能匯入
  const mism = p.issues.filter((x) => x.category === '餘額驗算不符').length;
  const dropped = p.issues.filter((x) => x.line).length;
  const badVouchers = fin.vouchers.filter((v) => !dup.has(v.number) && (v.debit !== v.credit || v.debit === 0 || v.lines.length < 2)).length;
  const accProblems = pl.errors.length + pl.post_errors.length;
  const accIssues = cls.issues.filter((x) => x.category === '科目建立不了' || x.category === '科目不能直接記帳');
  const meta = { source: st.fileName, period: p.period, status: '匯入前預覽（尚未匯入）' };

  // [狀態, 標題, 說明]；狀態：ok 通過、warn 有問題但不擋（有問題的部分不匯入）、no 擋下
  const checks = [
    fatal ? ['no', '讀取檔案', p.problems.join('\n')]
      : [mism || dropped ? 'warn' : 'ok', '逐筆驗算餘額', mism || dropped
        ? [dropped ? `有 ${money(dropped)} 筆分錄讀不到或沒有傳票號碼，不會匯入` : null, mism ? `有 ${money(mism)} 筆分錄的餘額和原系統印出的不一致，相關傳票如果借貸不平衡會略過，其餘照常匯入，匯入後請核對` : null].filter(Boolean).join('\n')
        : `${p.accounts.length} 個科目、${money(p.accounts.reduce((t, a) => t + a.line_count, 0))} 筆分錄，每一筆的餘額都和原系統印出的一致`],
    [cls.openingOk ? 'ok' : 'warn', '上期結餘借貸平衡', cls.openingOk ? `借貸各 ${money(p.opening.debit)} 元`
      : `可以開帳的科目借方、貸方對不起來，這次不會建立期初開帳傳票（其他傳票照常匯入）。${fin.openingBalanced ? '' : `原系統借方 ${money(p.opening.debit)}、貸方 ${money(p.opening.credit)}，相差 ${money(Math.abs(p.opening.debit - p.opening.credit))} 元，檔案可能只有部分科目。`}`],
    [badVouchers ? 'warn' : 'ok', '每張傳票借貸平衡', badVouchers ? `有 ${money(badVouchers)} 張傳票借貸不平衡，不會匯入。通常是因為檔案只匯出了部分科目，同一張傳票的另一邊在別的科目裡` : `${money(fin.vouchers.length)} 張傳票全部平衡`],
    [accProblems ? 'warn' : 'ok', '科目對照', (accProblems
      ? `${pl.errors.length ? `${pl.errors.length} 個科目建立不了` : ''}${pl.errors.length && pl.post_errors.length ? '、' : ''}${pl.post_errors.length ? `${pl.post_errors.length} 個科目不能直接記帳` : ''}，用到這些科目的傳票不會匯入；其他 ${pl.counts.create} 個科目會新增、${pl.counts.exists + pl.counts.rename} 個沿用`
      : `新增 ${pl.counts.create} 個、沿用 ${pl.counts.exists + pl.counts.rename} 個科目`) + (pl.auto_parents?.length ? `\n新系統沒有這些科目的上層，會依私立學校預設科目表自動補建 ${pl.auto_parents.length} 個上層科目（統制科目），匯入後可到「會計科目」修改名稱` : '')],
  ];
  const canFull = !fatal && (cls.importLines > 0 || p.accounts.some((a) => a.opening));
  const canAccounts = !fatal && pl.counts.create + pl.counts.rename > 0;

  const typeRows = p.typeCodes.filter((t) => !(st.skipClosing && t.closing === t.count)).map((t) => h('div', { class: 'type-map' },
    h('span', {}, `原系統種類「${t.code || '空白'}」`, h('span', { class: 'muted small' }, `　${money(t.count - (st.skipClosing ? t.closing : 0))} 張，例如 ${t.example.number}「${t.example.description.slice(0, 18)}」`)),
    h('select', { onchange: (e) => { st.typeMap[t.code] = e.target.value; } },
      Object.entries(VTYPE).map(([k, l]) => h('option', { value: k, selected: k === (st.typeMap[t.code] || (t.code === '1' ? 'receipt' : t.code === '2' ? 'payment' : 'transfer')) }, l)))));

  async function run(mode) {
    // 依目前的選項重新整理一次（種類對照可能改過）
    const f2 = finalize(p, { skipClosing: st.skipClosing, typeMap: st.typeMap });
    const c2 = classify(p, f2, pl, pl.duplicates);
    const vouchers = c2.importable;
    const skipNote = c2.skipped.length ? `有 ${money(c2.skipped.length)} 張傳票有問題，不會匯入，會整理在問題報告裡（可匯出 Excel）。` : '';
    const autoNote = pl.auto_parents?.length ? `另外會自動補建 ${pl.auto_parents.length} 個上層科目（依私立學校預設科目表）。` : '';
    const accNote = autoNote + (pl.counts.failed ? `${pl.counts.failed} 個科目建立不了，會列在問題報告裡。` : '');
    const summary = mode === 'full'
      ? `會建立 ${pl.counts.create} 個科目，並匯入 ${money(vouchers.length)} 張傳票（${money(c2.importLines)} 筆分錄），匯入後直接是「已過帳」。${dup.size ? `另有 ${money(dup.size)} 張之前已匯入過，會略過。` : ''}${skipNote}${accNote}${c2.openingOk ? '' : '期初開帳傳票這次不會建立。'}`
      : `會建立 ${pl.counts.create} 個科目${pl.counts.rename ? `、修改 ${pl.counts.rename} 個科目名稱` : ''}，不匯入任何傳票。${accNote}`;
    const report = mode === 'full' ? { issues: c2.issues, lines: c2.lines }
      : { issues: c2.issues.filter((x) => x.category === '科目建立不了'), lines: [] };
    dialog(mode === 'full' ? '確認匯入' : '確認只建立科目', [{ name: '_n', type: 'static', label: '內容', value: summary }], async () => {
      $('dlg').close();
      const prog = h('div', { class: 'progress' }, h('div', { class: 'bar' }));
      const msg = h('p', { class: 'muted' }, '準備中…');
      $('view').replaceChildren(h('section', {}, h('div', { class: 'page-head' }, h('h2', {}, '匯入中…')), h('div', { class: 'card' }, msg, prog, h('p', { class: 'muted small' }, '請不要關閉這個頁面。中途失敗的話資料不會有任何變更，可以重新匯入。'))));
      try {
        const lines = c2.importLines;
        const b = await api('POST', `/api/orgs/${state.orgId}/imports`, {
          mode, source_name: st.fileName, rename_to_file: st.rename,
          accounts: p.accounts.map((a) => ({ code: a.code, name: a.name, has_lines: a.line_count > 0 && !a.summary, summary: a.summary })),
          period_from: p.period?.from, period_to: p.period?.to,
          openings: p.accounts.filter((a) => !a.summary).map((a) => ({ code: a.code, amount: a.opening })),
          expected: f2.expected, line_count: lines, skipped_closing: f2.skipped, skipped_problem: c2.skipped.length, report,
        });
        if (mode === 'full') {
          // 只上傳可以匯入的傳票（已匯入過的傳票由系統略過），每次最多 CHUNK_LINES 行
          let seq = 0; let chunk = []; let n = 0;
          const flush = async () => {
            if (!chunk.length) return;
            await api('POST', `/api/orgs/${state.orgId}/imports/${b.id}/lines`, { start_seq: seq, vouchers: chunk });
            seq += n; chunk = []; n = 0;
            prog.firstChild.style.width = `${Math.round((seq / lines) * 90)}%`;
            msg.textContent = `上傳分錄 ${money(seq)} ／ ${money(lines)}`;
          };
          for (const v of vouchers) {
            if (n + v.lines.length > CHUNK_LINES) await flush();
            chunk.push({ number: v.number, date: v.date, voucher_type: v.voucher_type, description: v.description,
              lines: v.lines.map((l) => ({ code: l.code, debit: l.debit, credit: l.credit, memo: l.memo })) });
            n += v.lines.length;
          }
          await flush();
        }
        msg.textContent = '寫入傳票並過帳，接著核對每個科目的餘額…';
        prog.firstChild.style.width = '95%';
        st.result = await api('POST', `/api/orgs/${state.orgId}/imports/${b.id}/commit`, {});
        const { sortIssues } = await import('./gl-import.js');
        // 期初開帳以確認匯入時的實際結果為準
        st.report = { issues: sortIssues([...report.issues.filter((x) => !(mode === 'full' && x.source === 'opening')), ...(st.result.issues || [])]), lines: report.lines };
        state.fys = null;
        render();
      } catch (err) {
        $('view').replaceChildren(h('section', {}, h('div', { class: 'page-head' }, h('h2', {}, '匯入沒有完成')),
          h('p', { class: 'error' }, err.message), h('p', { class: 'muted' }, '資料沒有任何變更。'),
          h('button', { class: 'btn', onclick: () => render() }, '回到預覽')));
      }
    }, mode === 'full' ? '開始匯入' : '建立科目');
  }

  const opt = (label, key, hint, onchange) => h('label', { class: 'field check' },
    h('input', { type: 'checkbox', checked: st[key], onchange: async (e) => { st[key] = e.target.checked; if (onchange) await onchange(); render(); } }),
    h('span', {}, label, hint ? h('small', { class: 'muted' }, '　' + hint) : null));
  const kpi = (n, l, sub) => h('div', { class: 'kpi' }, h('b', {}, n), h('span', {}, l), sub ? h('small', { class: 'muted' }, sub) : null);
  const MARK = { ok: '✓', warn: '!', no: '✗' };

  return h('section', {},
    h('div', { class: 'page-head' }, h('button', { class: 'link back', onclick: () => { state.imp = null; render(); } }, '← 重新選擇檔案'), h('h2', {}, '匯入預覽'), h('span', { class: 'muted' }, st.fileName)),
    h('div', { class: 'kpis' },
      kpi(p.period ? `${rocDateText(p.period.from)} ～ ${rocDateText(p.period.to)}` : '—', '資料期間', p.period?.guessed ? '檔案沒有標示，依傳票日期推算' : null),
      kpi(p.accounts.length, '個科目', `新增 ${pl.counts.create}、沿用 ${pl.counts.exists + pl.counts.rename}${pl.counts.failed ? `、建立不了 ${pl.counts.failed}` : ''}`),
      kpi(money(cls.importable.length), '張傳票要匯入', [cls.skipped.length ? `有問題不匯入 ${money(cls.skipped.length)} 張` : null, fin.skipped ? `略過結轉下期 ${fin.skipped} 張` : null, dup.size ? `已匯入過 ${money(dup.size)} 張` : null].filter(Boolean).join('，') || null),
      kpi(money(cls.importLines), '筆分錄')),
    h('div', { class: 'card checks' }, checks.map(([k, t, d]) => h('div', { class: 'check-row ' + k },
      h('span', { class: 'mark' }, MARK[k]), h('div', {}, h('b', {}, t), h('div', { class: 'muted small pre' }, d))))),
    !fatal && cls.issues.length ? h('p', { class: 'notice warn' }, `有問題的部分不會擋下整批匯入：可以匯入的科目和傳票照常匯入，不能匯入的整理在下面的「問題報告」，每一筆都有原因和處理建議，可以匯出成 Excel。`) : null,
    [...p.notes, ...(plOpen ? ['有收益或費用科目一開始就有上期結餘。如果資料期間是從學年度第一天開始，這些金額會列在試算表的「以前學年度累計餘絀」'] : []),
      ...(pl.existing_posted_vouchers && !dup.size ? [`新系統裡已經有 ${money(pl.existing_posted_vouchers)} 張已過帳的傳票。期初開帳會自動扣掉新系統在 ${p.opening_date ? rocDateText(p.opening_date) : '期初'} 已有的餘額，不會重複；但如果你已經手動輸入過開帳傳票，請先確認`] : [])]
      .map((n) => h('p', { class: 'notice warn' }, n)),

    !fatal && cls.issues.length ? reportCard(cls.issues, () => downloadReport({ issues: cls.issues, lines: cls.lines }, meta),
      '期初開帳的部分是預估：確認匯入時會再扣掉新系統已有的餘額，匯入完成後的報告以實際結果為準。') : null,

    h('h3', { class: 'sub' }, '匯入選項'),
    h('div', { class: 'card import-opts' },
      opt('略過年底「結轉下期」傳票（建議）', 'skipClosing', '原系統在學年度最後一天會把每個科目歸零、結轉到下一期。新系統會自動把資產負債延續到下一學年度，不需要這張傳票'),
      opt('科目名稱以原系統為準', 'rename', '代碼相同、名稱不同時，把新系統的名稱改成原系統的', () => replan(st)),
      typeRows.length ? h('div', { class: 'field' }, h('span', {}, '傳票種類對照'), typeRows, h('small', { class: 'muted' }, '原系統的「種類」代碼要對應到新系統的哪一種傳票。只影響傳票上顯示的種類，不影響金額')) : null),

    h('h3', { class: 'sub' }, '科目對照'),
    pl.auto_parents?.length ? h('p', { class: 'notice' }, `新系統還沒有這些科目的上層科目，匯入時會依私立學校預設科目表自動補建：${pl.auto_parents.map((x) => `${x.code} ${x.name}`).join('、')}。這些是統制科目（不能直接記帳），名稱之後可以到「會計科目」修改。`) : null,
    pl.to_control.length ? h('p', { class: 'muted small' }, `這些新系統科目底下會加上原系統的明細科目，改為統制科目：${pl.to_control.map((x) => `${x.code} ${x.name}`).join('、')}`) : null,
    h('div', { class: 'table-wrap' }, h('table', { class: 'grid report-table' },
      h('thead', {}, h('tr', {}, ['代碼', '原系統名稱', '新系統', '放在', h('span', { class: 'num' }, '上期結餘'), h('span', { class: 'num' }, '借方'), h('span', { class: 'num' }, '貸方'), h('span', { class: 'num' }, '期末（結轉前）')].map((t) => h('th', {}, t)))),
      h('tbody', {}, p.accounts.map((a) => {
        const it = itemBy[a.code] || {};
        const exp = fin.expected.find((e) => e.code === a.code);
        const postErr = it.post_error && (a.line_count || a.opening) ? it.post_error : null;
        return h('tr', { class: it.error ? 'err' : a.summary ? 'sub' : '' },
          h('td', { class: 'code' }, a.code),
          h('td', {}, a.name, a.summary ? h('span', { class: 'pill tiny' }, '統制，明細由子科目匯入') : null,
            it.error ? h('div', { class: 'bad small' }, `不會建立：${it.error}`) : null, postErr ? h('div', { class: 'bad small' }, `分錄不會匯入：${postErr}`) : null),
          h('td', { class: 'nowrap' }, it.error ? h('span', { class: 'pill off' }, '建立不了') : it.action ? h('span', { class: 'pill ' + ACTION_LABEL[it.action][1] }, ACTION_LABEL[it.action][0]) : '',
            it.action === 'rename' ? h('div', { class: 'muted small' }, `原名：${it.existing_name}`) : null),
          h('td', { class: 'small' }, it.parent_code ? `${it.parent_code} ${it.parent_name}` : it.action && !it.error ? h('span', { class: 'muted' }, '（已存在）') : ''),
          h('td', { class: 'num' }, balText(a.opening)), h('td', { class: 'num' }, a.debit ? money(a.debit) : ''), h('td', { class: 'num' }, a.credit ? money(a.credit) : ''),
          h('td', { class: 'num' }, exp ? balText(exp.closing) : ''));
      })))),
    h('div', { class: 'v-actions sticky-actions' },
      h('button', { class: 'btn ghost', onclick: () => { state.imp = null; render(); } }, '取消'),
      h('button', { class: 'btn', disabled: !canAccounts, onclick: () => run('accounts'), title: canAccounts ? '先把科目表建好，傳票之後再匯入（有問題的科目會略過）' : (pl.counts.failed ? '沒有可以建立的科目，原因請看問題報告' : '檔案裡的科目新系統都已經有了，不需要再建立') }, accIssues.some((x) => x.category === '科目建立不了') ? '只建立可以建立的科目' : '只建立科目'),
      h('button', { class: 'btn primary', disabled: !canFull, onclick: () => run('full'), title: canFull ? '' : '檔案裡沒有可以匯入的傳票' }, cls.skipCount ? '匯入可以匯入的部分' : '匯入科目和傳票')));
}

function importResult(st) {
  const r = st.result; const p = st.parsed;
  const v = r.verify;
  const issues = st.report?.issues || [];
  const done = () => { state.imp = null; render(); };
  const toTrial = () => {
    state.imp = null; state.tab = 'reports';
    if (p.period) state.report = { kind: 'trial', showControl: true, hideZero: true, pending: p.period };
    render();
  };
  const partial = r.skipped_problem || r.opening_skipped || r.accounts_failed;
  return h('section', {},
    h('div', { class: 'page-head' }, h('h2', {}, r.mode === 'full' ? (partial ? '匯入完成（部分資料未匯入）' : '匯入完成') : '科目建立完成')),
    h('div', { class: 'card result' },
      h('div', { class: 'big-ok' }, '✓'),
      h('ul', {},
        h('li', {}, `新增 ${r.accounts_created} 個科目${r.accounts_renamed ? `，修改 ${r.accounts_renamed} 個科目名稱` : ''}${r.accounts_failed ? `；${r.accounts_failed} 個科目建立不了` : ''}`),
        r.mode === 'full' ? h('li', {}, `匯入 ${money(r.vouchers)} 張已過帳傳票（${money(r.lines)} 筆分錄）${r.opening_voucher ? '，含 1 張期初開帳傳票' : ''}`) : null,
        r.skipped_duplicates ? h('li', {}, `${money(r.skipped_duplicates)} 張之前已匯入過，已略過`) : null,
        r.skipped_problem ? h('li', { class: 'bad' }, `${money(r.skipped_problem)} 張傳票有問題，沒有匯入`) : null,
        r.opening_skipped ? h('li', { class: 'bad' }, '期初開帳傳票沒有建立（原因見問題報告）') : null),
      v ? (v.matched === v.checked
        ? h('p', { class: 'notice ok' }, `核對完成：${v.checked} 個科目在 ${rocDateText(v.as_of)} 的餘額，全部和原系統一致。`)
        : [h('p', { class: 'notice bad' }, `核對時有 ${v.checked - v.matched} 個科目的餘額和原系統不同${partial ? '（有傳票或期初開帳沒有匯入時，相關科目的餘額本來就會不同）' : ''}，請檢查：`),
          h('ul', {}, v.mismatches.map((m) => h('li', {}, `${m.code} ${m.name}：原系統 ${balText(m.expected)}，新系統 ${balText(m.actual)}`)))]) : null,
      h('div', { class: 'v-actions' }, h('button', { class: 'btn', onclick: done }, '回到匯入'), r.mode === 'full' ? h('button', { class: 'btn primary', onclick: toTrial }, '看試算表') : null)),
    issues.length ? reportCard(issues, () => downloadReport(st.report, { source: st.fileName, period: p.period, status: r.mode === 'full' ? `已匯入（${fmtTime(new Date().toISOString())}）` : '只建立科目' }),
      '修正問題後，可以重新匯入同一個檔案：已匯入的傳票會自動略過、不會重複，期初開帳也只會補差額。') : null);
}

// ---------- 用 Excel 匯入會計科目 ----------
const COA_ROWS_PREVIEW = 300;
function saveFile(bytes, name) {
  const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const rocStamp = () => { const d = new Date(); return `${d.getFullYear() - 1911}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
const safeName = (s) => String(s || '').replace(/\.xlsx$/i, '').replace(/[\\/:*?"<>|#%]/g, '_');

async function downloadCoaTemplate() {
  const [{ writeXlsx }, { templateSheets }] = await Promise.all([import('./xlsx-write.js'), import('./coa-import.js')]);
  const accounts = await api('GET', `/api/orgs/${state.orgId}/accounts`);
  saveFile(writeXlsx(templateSheets(accounts, { school: orgName() })), `會計科目匯入範本_${safeName(orgName()) || '學校'}.xlsx`);
}
async function downloadCoaReport(rep, meta) {
  const [{ writeXlsx }, { coaReportSheets }] = await Promise.all([import('./xlsx-write.js'), import('./coa-import.js')]);
  saveFile(writeXlsx(coaReportSheets(rep, { school: orgName(), ...meta })), `${safeName(meta.source) || '會計科目'}_匯入報告_${rocStamp()}.xlsx`);
}

function coaCard() {
  const input = h('input', { type: 'file', accept: '.xlsx', hidden: true, onchange: (e) => e.target.files[0] && readFile(e.target.files[0]) });
  const status = h('p', { class: 'muted', hidden: true });
  async function readFile(file) {
    status.hidden = false; status.className = 'muted'; status.textContent = `正在讀取 ${file.name}…`;
    try {
      const [{ readXlsx }, { parseCoaSheets }] = await Promise.all([import('./xlsx.js'), import('./coa-import.js')]);
      const parsed = parseCoaSheets(await readXlsx(await file.arrayBuffer()));
      if (!parsed.rows.length) throw new Error(parsed.problems[0]);
      const plan = await api('POST', `/api/orgs/${state.orgId}/imports/coa/plan`, { rows: parsed.rows });
      state.coa = { fileName: file.name, sheet: parsed.sheet, rows: parsed.rows, plan };
      render();
    } catch (err) { status.className = 'error'; status.textContent = err.message; }
  }
  const tplBtn = h('button', { class: 'btn', onclick: async () => {
    tplBtn.disabled = true; tplBtn.classList.add('busy');
    try { await downloadCoaTemplate(); } catch (err) { toast(err.message || '下載失敗', true); } finally { tplBtn.disabled = false; tplBtn.classList.remove('busy'); }
  } }, '⤓ 下載範本（Excel）');
  const drop = h('div', { class: 'drop', tabindex: 0, onclick: () => input.click(), onkeydown: (e) => { if (e.key === 'Enter') input.click(); },
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); }, ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) readFile(f); } },
  h('div', { class: 'drop-icon' }, '⤓'), h('b', {}, '把填好的會計科目範本拖到這裡'), h('span', { class: 'muted' }, '或點一下選擇檔案（.xlsx）'), input);
  return [
    h('h3', { class: 'sub' }, '匯入會計科目（Excel）'),
    h('div', { class: 'card import-intro' },
      h('ol', {},
        h('li', {}, h('b', {}, '下載範本：'), '範本裡附有填寫說明，以及新系統目前的科目表可以對照'),
        h('li', {}, h('b', {}, '填入科目：'), '一列一個科目，只有「科目代碼」和「科目名稱」必填。上層科目可以空白，系統會依代碼自動找'),
        h('li', {}, h('b', {}, '匯入：'), '先預覽，確認後一次建立。新系統已經有的科目、有問題的列會略過，整理成報告，可以匯出 Excel')),
      h('div', { class: 'toolbar' }, tplBtn),
      drop, status),
  ];
}

const COA_STATUS = { create: ['新增', 'ok'], exists: ['已有，略過', ''], skip: ['不匯入', 'off'] };
function coaIssueTable(issues, levelText) {
  return h('div', { class: 'table-wrap issues-wrap' }, h('table', { class: 'grid issues' },
    h('thead', {}, h('tr', {}, ['處理結果', '問題類別', 'Excel 列', '科目', '問題說明', '備註（處理建議）'].map((t) => h('th', {}, t)))),
    h('tbody', {}, issues.slice(0, ISSUE_PREVIEW).map((x) => h('tr', {},
      h('td', { class: 'nowrap' }, h('span', { class: 'pill ' + (x.category === '科目已存在' ? '' : x.level === 'skip' ? 'off' : 'warn') }, levelText(x))),
      h('td', { class: 'nowrap' }, x.category),
      h('td', { class: 'num' }, x.row ? `第 ${x.row} 列` : ''),
      h('td', { class: 'small' }, x.code ? h('span', { class: 'code' }, x.code) : '', x.name ? h('div', { class: 'muted' }, x.name) : null),
      h('td', { class: 'small' }, x.detail),
      h('td', { class: 'small muted' }, x.hint))))),
    issues.length > ISSUE_PREVIEW ? h('p', { class: 'muted small pad' }, `只顯示前 ${ISSUE_PREVIEW} 筆，共 ${money(issues.length)} 筆，完整內容請匯出 Excel。`) : null);
}
async function coaReportCard(rep, meta, intro) {
  const { levelText } = await import('./coa-import.js');
  const issues = rep.issues;
  const skip = issues.filter((x) => x.level === 'skip' && x.category !== '科目已存在').length;
  const exists = issues.filter((x) => x.category === '科目已存在').length;
  const warn = issues.length - skip - exists;
  const btn = h('button', { class: 'btn', onclick: async () => {
    btn.disabled = true; btn.classList.add('busy');
    try { await downloadCoaReport(rep, meta); } catch (err) { toast(err.message || '匯出失敗', true); } finally { btn.disabled = false; btn.classList.remove('busy'); }
  } }, '⤓ 匯出報告（Excel）');
  const parts = [skip ? `有問題不匯入 ${money(skip)} 筆` : null, exists ? `已有這個科目略過 ${money(exists)} 筆` : null, warn ? `請留意 ${money(warn)} 筆` : null].filter(Boolean);
  return [
    h('div', { class: 'page-head report-head' }, h('h3', { class: 'sub' }, `問題報告（${parts.join('、') || '沒有問題'}）`), btn),
    intro ? h('p', { class: 'muted small' }, intro) : null,
    issues.length ? coaIssueTable(issues, levelText) : null,
  ];
}

async function coaPreview(st) {
  const pl = st.plan; const c = pl.counts;
  const back = () => { state.coa = null; render(); };
  const willCreate = c.create + c.auto_parents;
  const kpi = (n, l, sub) => h('div', { class: 'kpi' }, h('b', {}, n), h('span', {}, l), sub ? h('small', { class: 'muted' }, sub) : null);
  const meta = { source: st.fileName, status: '匯入前預覽（尚未匯入）', autoParents: c.auto_parents };

  function run() {
    const summary = `會新增 ${c.create} 個科目${c.auto_parents ? `，另外依私立學校預設科目表自動補建 ${c.auto_parents} 個上層科目` : ''}${c.to_control ? `；${c.to_control} 個既有科目會改成統制科目` : ''}。`
      + `${c.exists ? `新系統已經有的 ${c.exists} 個科目會略過。` : ''}${c.failed ? `有問題的 ${c.failed} 列不會匯入。` : ''}略過的原因會整理成報告，可以匯出 Excel。`;
    dialog('確認匯入會計科目', [{ name: '_n', type: 'static', label: '內容', value: summary }], async () => {
      const res = await api('POST', `/api/orgs/${state.orgId}/imports/coa/commit`, { rows: st.rows, source_name: st.fileName });
      st.result = res;
      state.accounts = [];
      toast(`已新增 ${res.accounts_created} 個科目`);
      render();
    }, `匯入 ${willCreate} 個科目`);
  }

  const shown = pl.rows.slice(0, COA_ROWS_PREVIEW);
  return h('section', {},
    h('div', { class: 'page-head' }, h('button', { class: 'link back', onclick: back }, '← 重新選擇檔案'), h('h2', {}, '匯入會計科目預覽'), h('span', { class: 'muted' }, `${st.fileName}（工作表「${st.sheet}」）`)),
    h('div', { class: 'kpis' },
      kpi(money(c.total), '列科目', '檔案裡填寫的列數'),
      kpi(money(c.create), '個會新增', c.auto_parents ? `另外自動補建 ${c.auto_parents} 個上層科目` : null),
      kpi(money(c.exists), '個已有，略過', '新系統已經有這個代碼，不會修改'),
      kpi(money(c.failed), '列有問題，不匯入', c.failed ? '原因和處理建議請看下方報告' : null)),
    c.auto_parents ? h('p', { class: 'notice' }, `新系統和檔案裡都沒有這些上層科目，會依私立學校預設科目表自動補建：${pl.auto_parents.map((x) => `${x.code} ${x.name}`).join('、')}。這些是統制科目，名稱之後可以到「會計科目」修改。`) : null,
    c.to_control ? h('p', { class: 'notice warn' }, `這些新系統的明細科目底下會加上子科目，改為統制科目（不能直接記帳）：${pl.to_control.map((x) => `${x.code} ${x.name}`).join('、')}`) : null,
    pl.issues.length ? await coaReportCard(pl, meta, '有問題的列不會擋下整批匯入：可以建立的科目照常建立，其餘略過。修正後重新匯入同一個檔案即可，已經建立的科目會自動略過。') : null,
    h('h3', { class: 'sub' }, '逐列結果'),
    h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, ['Excel 列', '代碼', '名稱', '結果', '放在', '明細／統制', '正常餘額', '說明'].map((t) => h('th', {}, t)))),
      h('tbody', {}, shown.map((r) => h('tr', { class: r.status === 'skip' ? 'err' : '' },
        h('td', { class: 'num' }, r.row), h('td', { class: 'code' }, r.code), h('td', {}, r.name),
        h('td', { class: 'nowrap' }, h('span', { class: 'pill ' + COA_STATUS[r.status][1] }, COA_STATUS[r.status][0])),
        h('td', { class: 'small nowrap' }, r.parent_code || (r.status === 'create' ? '（最上層）' : '')),
        h('td', { class: 'nowrap' }, r.status === 'create' ? (r.postable ? '明細' : '統制') : ''),
        h('td', { class: 'nowrap' }, r.status === 'create' ? (r.normal_balance === 'credit' ? '貸' : '借') : ''),
        h('td', { class: 'small' + (r.status === 'skip' ? ' bad' : ' muted') }, r.status === 'create' ? '' : r.note))))),
      pl.rows.length > COA_ROWS_PREVIEW ? h('p', { class: 'muted small pad' }, `只顯示前 ${COA_ROWS_PREVIEW} 列，共 ${money(pl.rows.length)} 列，完整內容請匯出報告。`) : null),
    h('div', { class: 'v-actions sticky-actions' },
      h('button', { class: 'btn ghost', onclick: back }, '取消'),
      h('button', { class: 'btn primary', disabled: !willCreate, onclick: run,
        title: willCreate ? '' : c.exists === c.total ? '檔案裡的科目新系統都已經有了，沒有要新增的科目' : '沒有可以新增的科目，原因請看問題報告' },
      willCreate ? `匯入 ${willCreate} 個科目` : '沒有可以匯入的科目')));
}

async function coaResult(st) {
  const r = st.result;
  const done = () => { state.coa = null; render(); };
  return h('section', {},
    h('div', { class: 'page-head' }, h('h2', {}, r.accounts_failed ? '會計科目匯入完成（部分列未匯入）' : '會計科目匯入完成')),
    h('div', { class: 'card result' },
      h('div', { class: 'big-ok' }, '✓'),
      h('ul', {},
        h('li', {}, `新增 ${r.accounts_from_file} 個科目${r.auto_parents ? `，另外自動補建 ${r.auto_parents} 個上層科目` : ''}`),
        r.to_control ? h('li', {}, `${r.to_control} 個既有科目改為統制科目`) : null,
        r.skipped_exists ? h('li', {}, `${r.skipped_exists} 個科目新系統已經有了，略過`) : null,
        r.accounts_failed ? h('li', { class: 'bad' }, `${r.accounts_failed} 列有問題，沒有匯入（原因見報告）`) : null),
      h('div', { class: 'v-actions' }, h('button', { class: 'btn', onclick: done }, '回到資料匯入'),
        h('button', { class: 'btn primary', onclick: () => { state.coa = null; state.tab = 'accounts'; render(); } }, '看會計科目表'))),
    r.issues.length ? await coaReportCard(r, { source: st.fileName, status: `已匯入（${fmtTime(new Date().toISOString())}）`, autoParents: r.auto_parents },
      '修正問題後，可以重新匯入同一個檔案：已經建立的科目會自動略過，不會重複。之後在「資料匯入」的匯入紀錄裡也可以再匯出這份報告。') : null);
}

const rocDateText = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${y - 1911}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`; };

// ---------- 客戶供應商對照表 ----------
const PKIND_SHORT = { customer: '客戶', vendor: '供應商', both: '客戶兼供應商', other: '其他' };
const PGROUPS = [['basic', '基本資料'], ['contact', '聯絡方式'], ['addr', '地址'], ['other', '其他']];

async function viewParties() {
  if (state.pimp) return partyImportView(state.pimp);
  if (state.party) return partyEditor(state.party);
  const { KINDS } = await import('./party-fields.js');
  const list = await api('GET', `/api/orgs/${state.orgId}/parties`);
  const canWrite = CAN.party.includes(state.role);
  const f = state.pfilter ||= { q: '', kind: '', inactive: false };
  const host = h('div', { class: 'table-wrap' });
  const count = h('span', { class: 'muted' });
  function draw() {
    const q = f.q.toLowerCase();
    const rows = list.filter((p) => (f.inactive || p.is_active) && (!f.kind || p.kind === f.kind)
      && (!q || [p.code, p.short_name, p.full_name, p.tax_id, p.contact, p.phone, p.mobile].some((x) => x && String(x).toLowerCase().includes(q))));
    count.textContent = `共 ${money(list.filter((p) => p.is_active).length)} 筆啟用中${q || f.kind ? `，符合 ${money(rows.length)} 筆` : ''}`;
    const shown = rows.slice(0, 500);
    host.replaceChildren(h('table', { class: 'grid' + (canWrite ? ' click' : '') },
      h('thead', {}, h('tr', {}, ['代號', '簡稱', '類別', '統一編號', '聯絡人', '電話', '行動電話', '狀態'].map((t) => h('th', {}, t)))),
      h('tbody', {}, shown.map((p) => h('tr', { class: p.is_active ? '' : 'inactive', tabindex: canWrite ? 0 : null,
        onclick: canWrite ? () => { state.party = { id: p.id, data: p }; render(); } : null },
        h('td', { class: 'code' }, p.code),
        h('td', {}, p.short_name, p.full_name && p.full_name !== p.short_name ? h('div', { class: 'desc' }, p.full_name) : null),
        h('td', { class: 'nowrap' }, PKIND_SHORT[p.kind]), h('td', { class: 'code' }, p.tax_id || ''),
        h('td', {}, p.contact || ''), h('td', { class: 'nowrap' }, p.phone || ''), h('td', { class: 'nowrap' }, p.mobile || ''),
        h('td', {}, p.is_active ? '' : h('span', { class: 'pill off' }, '已停用')))))));
    if (!rows.length) host.append(h('p', { class: 'muted pad' }, list.length ? '沒有符合的客戶供應商' : '還沒有任何客戶供應商，可以按「新增」或「匯入 Excel」。'));
    if (rows.length > shown.length) host.append(h('p', { class: 'muted small pad' }, `只顯示前 500 筆，請用搜尋縮小範圍。`));
  }
  const exportBtn = h('button', { class: 'btn ghost', onclick: async () => {
    const [{ writeXlsx }, { templateSheets }] = await Promise.all([import('./xlsx-write.js'), import('./party-import.js')]);
    saveFile(writeXlsx(templateSheets(list, { school: orgName() })), `客戶供應商對照表_${safeName(orgName()) || '學校'}_${rocStamp()}.xlsx`);
  } }, '⤓ 匯出 Excel');
  draw();
  return h('section', {},
    h('div', { class: 'page-head' }, h('h2', {}, '客戶供應商對照表'), count, h('div', { class: 'spacer' }),
      canWrite ? h('button', { class: 'btn', onclick: () => { state.pimp = {}; render(); } }, '⤓ 匯入 Excel') : null,
      canWrite ? h('button', { class: 'btn primary', onclick: () => { state.party = { id: null }; render(); } }, '＋ 新增') : null),
    h('div', { class: 'toolbar' },
      h('input', { type: 'search', placeholder: '搜尋代號、名稱、統編、聯絡人、電話', value: f.q, oninput: (e) => { f.q = e.target.value.trim(); draw(); } }),
      h('select', { class: 'plain', onchange: (e) => { f.kind = e.target.value; draw(); } }, h('option', { value: '' }, '全部類別'),
        Object.entries(PKIND_SHORT).map(([k, l]) => h('option', { value: k, selected: f.kind === k }, l))),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: f.inactive, onchange: (e) => { f.inactive = e.target.checked; draw(); } }), h('span', {}, '顯示已停用')),
      h('div', { class: 'spacer' }), exportBtn),
    host,
    h('p', { class: 'muted small' }, `客戶供應商建立後代號不能修改，也不能刪除；不再往來的請停用。類別：${Object.values(KINDS).join('、')}。`));
}

async function partyEditor(ctxP) {
  const [{ FIELDS, KINDS, INVOICE_METHODS }, list] = await Promise.all([import('./party-fields.js'), api('GET', `/api/orgs/${state.orgId}/parties`)]);
  const p = ctxP.id ? (list.find((x) => x.id === ctxP.id) || ctxP.data) : { kind: 'vendor', is_active: 1 };
  const isEdit = !!ctxP.id;
  const inputs = {};
  const dlParties = h('datalist', { id: 'party-billto' }, list.filter((x) => x.is_active && x.id !== p.id).map((x) => h('option', { value: x.code }, x.short_name)));
  const dlMethods = h('datalist', { id: 'party-methods' }, INVOICE_METHODS.map((m) => h('option', { value: m })));
  const fieldEl = (f) => {
    let el;
    if (f.type === 'kind') el = h('select', {}, Object.entries(KINDS).map(([k, l]) => h('option', { value: k, selected: p.kind === k }, l)));
    else if (f.key === 'code' && isEdit) el = h('input', { value: p.code, disabled: true });
    else el = h('input', { value: p[f.key] ?? '', maxlength: f.type === 'num' ? null : f.max, inputmode: f.type === 'num' || f.type === 'zip' || f.type === 'taxid' ? 'decimal' : null,
      type: f.type === 'email' ? 'email' : 'text', list: f.key === 'bill_to' ? 'party-billto' : f.key === 'invoice_method' ? 'party-methods' : null,
      placeholder: f.key === 'code' ? '例如 22638308 或 A1001' : f.key === 'short_name' ? '輸入傳票時顯示的名稱' : '' });
    inputs[f.key] = el;
    const wide = /addr|full_name|note|email/.test(f.key);
    return h('label', { class: 'field' + (wide ? ' wide2' : '') }, h('span', {}, f.label, f.required ? h('b', { class: 'bad' }, ' *') : null), el,
      f.key === 'code' && isEdit ? h('small', { class: 'muted' }, '代號建立後不能修改') : f.hint ? h('small', { class: 'muted' }, f.hint) : null);
  };
  const active = h('input', { type: 'checkbox', checked: !!p.is_active });
  const err = h('p', { class: 'error', hidden: true });
  const back = () => { state.party = null; render(); };
  async function save() {
    err.hidden = true;
    const body = Object.fromEntries(Object.entries(inputs).filter(([, el]) => !el.disabled).map(([k, el]) => [k, el.value.trim()]));
    if (isEdit) body.is_active = active.checked;
    try {
      const r = isEdit ? await api('PATCH', `/api/orgs/${state.orgId}/parties/${p.id}`, body) : await api('POST', `/api/orgs/${state.orgId}/parties`, body);
      toast(`已儲存 ${r.code} ${r.short_name}${r.warnings?.length ? '（提醒：' + r.warnings.join('；') + '）' : ''}`, !!r.warnings?.length);
      back();
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  }
  return h('section', {},
    h('div', { class: 'page-head' }, h('button', { class: 'link back', onclick: back }, '← 客戶供應商列表'),
      h('h2', {}, isEdit ? `修改 ${p.code} ${p.short_name}` : '新增客戶供應商')),
    dlParties, dlMethods,
    ...PGROUPS.map(([g, title]) => h('div', { class: 'card party-group' }, h('h3', { class: 'sub' }, title),
      h('div', { class: 'party-form' }, FIELDS.filter((f) => f.group === g).map(fieldEl)))),
    isEdit ? h('label', { class: 'field check' }, active, h('span', {}, '啟用中（不再往來的請取消勾選；處理中的傳票有用到時不能停用）')) : null,
    err,
    h('div', { class: 'v-actions sticky-actions' }, h('button', { class: 'btn ghost', onclick: back }, '取消'), h('button', { class: 'btn primary', onclick: save }, '儲存')));
}

// 匯入客戶供應商（Excel）
async function downloadPartyReport(rep, meta) {
  const [{ writeXlsx }, { partyReportSheets }] = await Promise.all([import('./xlsx-write.js'), import('./party-import.js')]);
  saveFile(writeXlsx(partyReportSheets(rep, { school: orgName(), ...meta })), `${safeName(meta.source) || '客戶供應商'}_匯入報告_${rocStamp()}.xlsx`);
}
const PSTATUS = { create: ['新增', 'ok'], exists: ['已有，略過', ''], dup: ['重複，略過', ''], skip: ['不匯入', 'off'] };

async function partyImportView(st) {
  const back = () => { state.pimp = null; render(); };
  const base = `/api/orgs/${state.orgId}/parties`;
  const btnBusy = (label, fn, cls = 'btn') => { const b = h('button', { class: cls, onclick: async () => {
    b.disabled = true; b.classList.add('busy');
    try { await fn(); } catch (e) { toast(e.message || '失敗', true); } finally { b.disabled = false; b.classList.remove('busy'); }
  } }, label); return b; };
  const kpi = (n, l, sub) => h('div', { class: 'kpi' }, h('b', {}, n), h('span', {}, l), sub ? h('small', { class: 'muted' }, sub) : null);
  const issueTbl = (issues, levelText) => h('div', { class: 'table-wrap issues-wrap' }, h('table', { class: 'grid issues' },
    h('thead', {}, h('tr', {}, ['處理結果', '問題類別', 'Excel 列', '代號', '問題說明', '備註（處理建議）'].map((t) => h('th', {}, t)))),
    h('tbody', {}, issues.slice(0, ISSUE_PREVIEW).map((x) => h('tr', {},
      h('td', { class: 'nowrap' }, h('span', { class: 'pill ' + (x.level === 'skip' ? (/重複/.test(levelText(x)) ? '' : 'off') : 'warn') }, levelText(x))),
      h('td', { class: 'nowrap' }, x.category), h('td', { class: 'num' }, x.row ? `第 ${x.row} 列` : ''),
      h('td', { class: 'small' }, h('span', { class: 'code' }, x.code || ''), x.name ? h('div', { class: 'muted' }, x.name) : null),
      h('td', { class: 'small' }, x.detail), h('td', { class: 'small muted' }, x.hint))))),
    issues.length > ISSUE_PREVIEW ? h('p', { class: 'muted small pad' }, `只顯示前 ${ISSUE_PREVIEW} 筆，共 ${money(issues.length)} 筆，完整內容請匯出 Excel。`) : null);
  const { levelText } = await import('./party-import.js');

  // 匯入完成
  if (st.result) {
    const r = st.result;
    return h('section', {},
      h('div', { class: 'page-head' }, h('h2', {}, r.failed ? '匯入完成（部分資料未匯入）' : '匯入完成')),
      h('div', { class: 'card result' }, h('div', { class: 'big-ok' }, '✓'),
        h('ul', {},
          h('li', {}, `新增 ${money(r.created)} 筆客戶供應商`),
          r.exists ? h('li', {}, `${money(r.exists)} 筆新系統已經有了，略過`) : null,
          r.dup ? h('li', {}, `${money(r.dup)} 筆在檔案裡重複，略過`) : null,
          r.failed ? h('li', { class: 'bad' }, `${money(r.failed)} 筆有問題，沒有匯入`) : null,
          r.warn ? h('li', {}, `${money(r.warn)} 個欄位需要補正（資料已匯入）`) : null),
        h('div', { class: 'v-actions' },
          btnBusy('⤓ 匯出匯入報告（Excel）', () => downloadPartyReport(r, { source: st.fileName, status: `已匯入（${fmtTime(new Date().toISOString())}）` })),
          h('button', { class: 'btn primary', onclick: back }, '看客戶供應商列表'))),
      r.issues.length ? [h('h3', { class: 'sub' }, '問題清單'), issueTbl(r.issues, levelText)] : null);
  }

  // 預覽
  if (st.plan) {
    const pl = st.plan; const c = pl.counts;
    const replan = async (kind) => { st.kind = kind; st.plan = await api('POST', `${base}/import/plan`, { rows: st.rows, default_kind: kind }); render(); };
    const kindSel = h('select', { class: 'plain', onchange: (e) => replan(e.target.value).catch((x) => toast(x.message, true)) },
      Object.entries(PKIND_SHORT).map(([k, l]) => h('option', { value: k, selected: k === pl.default_kind }, l)));
    const meta = { source: st.fileName, status: '匯入前預覽（尚未匯入）' };
    const go = () => dialog('確認匯入客戶供應商', [{ name: '_n', type: 'static', label: '內容',
      value: `會新增 ${money(c.create)} 筆。${c.exists ? `新系統已經有的 ${money(c.exists)} 筆會略過。` : ''}${c.dup ? `檔案裡重複的 ${money(c.dup)} 筆會略過。` : ''}${c.failed ? `有問題的 ${money(c.failed)} 筆不匯入。` : ''}完成後可以匯出匯入報告。` }],
    async () => { st.result = await api('POST', `${base}/import/commit`, { rows: st.rows, default_kind: pl.default_kind, source_name: st.fileName }); toast(`已新增 ${money(st.result.created)} 筆`); render(); },
    `匯入 ${money(c.create)} 筆`);
    return h('section', {},
      h('div', { class: 'page-head' }, h('button', { class: 'link back', onclick: () => { state.pimp = {}; render(); } }, '← 重新選擇檔案'), h('h2', {}, '匯入預覽'), h('span', { class: 'muted' }, `${st.fileName}（工作表「${st.sheet}」）`)),
      h('div', { class: 'kpis' },
        kpi(money(c.total), '筆資料'), kpi(money(c.create), '筆會新增', c.warn ? `其中 ${money(c.warn)} 個欄位需要補正` : null),
        kpi(money(c.exists + c.dup), '筆重複，略過', `新系統已有 ${money(c.exists)}、檔案裡重複 ${money(c.dup)}`),
        kpi(money(c.failed), '筆有問題，不匯入')),
      h('div', { class: 'card import-opts' }, h('label', { class: 'field' }, h('span', {}, '檔案沒有填「類別」的，一律設為'), kindSel,
        h('small', { class: 'muted' }, '原系統的對照表沒有類別欄。之後可以在列表裡個別修改'))),
      pl.issues.length ? [h('div', { class: 'page-head report-head' }, h('h3', { class: 'sub' }, `匯入錯誤報告（${money(pl.issues.length)} 筆）`),
        btnBusy('⤓ 匯出匯入報告（Excel）', () => downloadPartyReport(pl, meta))), issueTbl(pl.issues, levelText)] : null,
      h('h3', { class: 'sub' }, '逐列結果'),
      h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
        h('thead', {}, h('tr', {}, ['Excel 列', '代號', '名稱', '結果', '說明'].map((t) => h('th', {}, t)))),
        h('tbody', {}, pl.rows.slice(0, 300).map((r) => h('tr', { class: r.status === 'skip' ? 'err' : '' },
          h('td', { class: 'num' }, r.row), h('td', { class: 'code' }, r.code), h('td', {}, r.name),
          h('td', { class: 'nowrap' }, h('span', { class: 'pill ' + PSTATUS[r.status][1] }, PSTATUS[r.status][0])),
          h('td', { class: 'small muted' }, r.note))))),
        pl.rows.length > 300 ? h('p', { class: 'muted small pad' }, `只顯示前 300 列，共 ${money(pl.rows.length)} 列，完整內容請匯出報告。`) : null),
      h('div', { class: 'v-actions sticky-actions' }, h('button', { class: 'btn ghost', onclick: back }, '取消'),
        h('button', { class: 'btn primary', disabled: !c.create, onclick: go }, c.create ? `匯入 ${money(c.create)} 筆` : '沒有可以匯入的資料')));
  }

  // 選擇檔案
  const hist = await api('GET', `${base}/imports`);
  const status = h('p', { class: 'muted', hidden: true });
  const input = h('input', { type: 'file', accept: '.xlsx', hidden: true, onchange: (e) => e.target.files[0] && readFile(e.target.files[0]) });
  async function readFile(file) {
    status.hidden = false; status.className = 'muted'; status.textContent = `正在讀取 ${file.name}…`;
    try {
      const [{ readXlsx }, { parsePartySheets }] = await Promise.all([import('./xlsx.js'), import('./party-import.js')]);
      const parsed = parsePartySheets(await readXlsx(await file.arrayBuffer()));
      if (!parsed.rows.length) throw new Error(parsed.problems[0]);
      const plan = await api('POST', `${base}/import/plan`, { rows: parsed.rows, default_kind: 'both' });
      Object.assign(st, { fileName: file.name, sheet: parsed.sheet, rows: parsed.rows, plan });
      render();
    } catch (e) { status.className = 'error'; status.textContent = e.message; }
  }
  const drop = h('div', { class: 'drop', tabindex: 0, onclick: () => input.click(), onkeydown: (e) => { if (e.key === 'Enter') input.click(); },
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); }, ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) readFile(f); } },
  h('div', { class: 'drop-icon' }, '⤓'), h('b', {}, '把客戶供應商對照表 Excel 拖到這裡'), h('span', { class: 'muted' }, '或點一下選擇檔案（.xlsx）'), input);
  return h('section', {},
    h('div', { class: 'page-head' }, h('button', { class: 'link back', onclick: back }, '← 客戶供應商列表'), h('h2', {}, '匯入客戶供應商')),
    h('div', { class: 'card import-intro' },
      h('ol', {},
        h('li', {}, '可以直接匯入原會計系統匯出的「客戶供應商對照表」，也可以下載範本自己填'),
        h('li', {}, h('b', {}, '重複的會跳過：'), '新系統已經有的代號不會被修改；同一個代號在檔案裡出現兩次，只匯入第一筆'),
        h('li', {}, h('b', {}, '匯入錯誤報告：'), '沒有代號、沒有名稱的不匯入；個別欄位格式錯誤的照樣匯入但該欄留空。全部整理成報告，可以匯出 Excel')),
      h('div', { class: 'toolbar' }, btnBusy('⤓ 下載範本（Excel）', async () => {
        const [{ writeXlsx }, { templateSheets }] = await Promise.all([import('./xlsx-write.js'), import('./party-import.js')]);
        saveFile(writeXlsx(templateSheets([], { school: orgName() })), '客戶供應商匯入範本.xlsx');
      })),
      drop, status),
    hist.length ? [h('h3', { class: 'sub' }, '匯入紀錄'), h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, ['匯入時間', '檔案', h('span', { class: 'num' }, '新增'), h('span', { class: 'num' }, '略過'), h('span', { class: 'num' }, '未匯入'), ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, hist.map((b) => h('tr', {},
        h('td', { class: 'nowrap' }, fmtTime(b.created_at), h('div', { class: 'muted small' }, b.created_by_email.split('@')[0])),
        h('td', {}, b.source_name || '—'), h('td', { class: 'num' }, money(b.result.created)),
        h('td', { class: 'num' }, money((b.result.exists || 0) + (b.result.dup || 0))), h('td', { class: 'num' }, money(b.result.failed || 0)),
        h('td', { class: 'actions' }, btnBusy('⤓ 匯入報告', async () => {
          const rep = await api('GET', `${base}/imports/${b.id}/report`);
          await downloadPartyReport(rep, { source: rep.source_name, status: `已匯入（${fmtTime(rep.created_at)}）` });
        }, 'link')))))))] : null);
}

// ---------- 成員 ----------
async function viewMembers() {
  const org = await api('GET', `/api/orgs/${state.orgId}`);
  const members = await api('GET', `/api/orgs/${state.orgId}/members`);
  const roleOpts = Object.entries(state.me.roles);
  const add = () => dialog('新增成員', [
    { name: 'email', label: '學校 email', type: 'email', required: true, placeholder: `name@${org.allowed_domains.split(',')[0]}` },
    { name: 'role', label: '角色', type: 'select', value: 'viewer', options: roleOpts },
  ], async (v) => { await api('POST', `/api/orgs/${state.orgId}/members`, v); toast('已加入名單'); render(); }, '加入');
  const edit = (m) => dialog(`修改 ${m.email}`, [
    { name: 'role', label: '角色', type: 'select', value: m.role, options: roleOpts },
    { name: 'is_active', label: '允許登入使用', type: 'checkbox', value: m.is_active },
  ], async (v) => { await api('PATCH', `/api/orgs/${state.orgId}/members/${m.user_id}`, v); toast('已儲存'); render(); });

  return h('section', {},
    h('div', { class: 'page-head' }, h('h2', {}, '成員與權限'), h('div', { class: 'spacer' }), h('button', { class: 'btn primary', onclick: add }, '＋ 新增成員')),
    h('p', { class: 'muted' }, `只有名單內、且 email 屬於 ${org.allowed_domains} 的帳號可以登入。`),
    h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, ['Email', '姓名', '角色', '狀態', '最近登入', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, members.map((m) => h('tr', { class: m.is_active ? '' : 'inactive' },
        h('td', {}, m.email), h('td', {}, m.display_name || h('span', { class: 'muted' }, '尚未登入')),
        h('td', {}, state.me.roles[m.role]), h('td', {}, m.is_active ? h('span', { class: 'pill ok' }, '啟用') : h('span', { class: 'pill off' }, '停用')),
        h('td', {}, fmtTime(m.last_login_at)),
        h('td', { class: 'actions' }, h('button', { class: 'link', onclick: () => edit(m) }, '修改'))))))),
    h('details', { class: 'help' }, h('summary', {}, '各角色可以做什麼？'),
      h('ul', {},
        h('li', {}, h('b', {}, '系統管理員：'), '管理成員、學校設定、科目表；可以製票，也可以核准、退回、沖銷'),
        h('li', {}, h('b', {}, '會計：'), '維護科目表、製票與送審、查看稽核紀錄'),
        h('li', {}, h('b', {}, '出納：'), '製票與送審（例如收付款）'),
        h('li', {}, h('b', {}, '主管（核章）：'), '核准過帳、退回、沖銷傳票，查看稽核紀錄'),
        h('li', {}, h('b', {}, '檢視：'), '只能查看科目與傳票'))));
}

// ---------- 稽核 ----------
async function viewAudit() {
  const rows = await api('GET', `/api/orgs/${state.orgId}/audit?limit=200`);
  const summary = (r) => {
    const a = r.after_json ? JSON.parse(r.after_json) : {};
    const b = r.before_json ? JSON.parse(r.before_json) : {};
    if (r.entity === 'account' && r.action === 'update') {
      const changed = Object.keys(a).filter((k) => k !== 'updated_at' && k !== 'reason' && JSON.stringify(a[k]) !== JSON.stringify(b[k]));
      return `${a.code || ''} ${a.name || ''} ${a.reason || ''}`.trim() + (changed.length ? `（變更：${changed.map((k) => FIELD[k] || k).join('、')}）` : '');
    }
    if (r.entity === 'account') return `${a.code} ${a.name}`;
    if (r.entity === 'accounts') return `${a.template}，共 ${a.count} 個科目`;
    if (r.entity === 'membership') return `${a.email}：${state.me.roles[a.role] || a.role}${a.is_active === 0 ? '（停用）' : ''}`;
    if (r.entity === 'org') return a.name + (a.require_separate_approver !== undefined && a.require_separate_approver !== b.require_separate_approver ? `（製票人不得核准：${a.require_separate_approver ? '開' : '關'}）` : '');
    if (r.entity === 'voucher') {
      const what = `${r.voucher_number || '（未編號）'} ${r.voucher_description || ''}`.trim();
      return what + (a.total != null ? `，${money(a.total)} 元` : '') + (a.reason && r.action !== 'create' ? `；原因：${a.reason}` : '');
    }
    return '';
  };
  return h('section', {},
    h('div', { class: 'page-head' }, h('h2', {}, '稽核紀錄'), h('span', { class: 'muted' }, '紀錄只能新增，任何人都無法修改或刪除')),
    h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, ['時間', '操作者', '動作', '對象', '內容'].map((t) => h('th', {}, t)))),
      h('tbody', {}, rows.map((r) => h('tr', {},
        h('td', { class: 'nowrap' }, fmtTime(r.created_at)), h('td', {}, r.actor_email || '系統'),
        h('td', { class: 'nowrap' }, ACTION[r.action] || r.action), h('td', { class: 'nowrap' }, ENTITY[r.entity] || r.entity), h('td', {}, summary(r))))))));
}

// ---------- 學校設定 ----------
async function viewSettings() {
  const org = await api('GET', `/api/orgs/${state.orgId}`);
  const sa = state.me.user.is_super_admin;
  const f = h('form', { class: 'card form', onsubmit: async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(f));
    const body = { name: fd.name, short_name: fd.short_name, fiscal_year_start_month: Number(fd.fiscal_year_start_month), require_separate_approver: fd.require_separate_approver === 'on' };
    if (sa) body.allowed_domains = fd.allowed_domains;
    try { await api('PATCH', `/api/orgs/${state.orgId}`, body); toast('已儲存'); await loadMe(); render(); } catch (err) { toast(err.message, true); }
  } },
  h('label', { class: 'field' }, h('span', {}, '學校全名'), h('input', { name: 'name', value: org.name, required: true })),
  h('label', { class: 'field' }, h('span', {}, '簡稱'), h('input', { name: 'short_name', value: org.short_name || '' })),
  h('label', { class: 'field' }, h('span', {}, '會計年度起始月份'),
    h('select', { name: 'fiscal_year_start_month' }, Array.from({ length: 12 }, (_, i) => h('option', { value: i + 1, selected: org.fiscal_year_start_month === i + 1 }, `${i + 1} 月`))),
    h('small', { class: 'muted' }, '私立學校通常為 8 月 1 日至隔年 7 月 31 日')),
  h('label', { class: 'field check' }, h('input', { type: 'checkbox', name: 'require_separate_approver', checked: !!org.require_separate_approver }),
    h('span', {}, '製票人和送審人不能核准自己的傳票（建議開啟）')),
  h('label', { class: 'field' }, h('span', {}, '允許登入的 email 網域'),
    h('input', { name: 'allowed_domains', value: org.allowed_domains, disabled: !sa }),
    h('small', { class: 'muted' }, sa ? '多個網域用逗號分隔' : '只有平台管理員可以修改')),
  h('div', {}, h('button', { class: 'btn primary' }, '儲存')));
  return h('section', {}, h('div', { class: 'page-head' }, h('h2', {}, '學校設定')), f);
}

// ---------- 所有學校（平台管理員） ----------
async function viewOrgs() {
  const orgs = await api('GET', '/api/orgs');
  const add = () => dialog('新增學校', [
    { name: 'name', label: '學校全名', required: true },
    { name: 'short_name', label: '簡稱' },
    { name: 'allowed_domains', label: '允許登入的 email 網域', required: true, placeholder: 'mail.thvs.tp.edu.tw' },
    { name: 'fiscal_year_start_month', label: '會計年度起始月份', type: 'select', value: '8', options: Array.from({ length: 12 }, (_, i) => [String(i + 1), `${i + 1} 月`]) },
    { name: 'admin_email', label: '這所學校的第一位系統管理員 email', type: 'email', required: true },
    { name: 'seed_template', label: '套用私立學校預設科目表', type: 'checkbox', value: true },
  ], async (v) => {
    const r = await api('POST', '/api/orgs', { ...v, fiscal_year_start_month: Number(v.fiscal_year_start_month) });
    toast(`已建立 ${r.org.name}，套用 ${r.seeded_accounts} 個科目`);
    state.orgId = r.org.id; localStorage.setItem('orgId', r.org.id);
    await loadMe(); state.tab = 'accounts'; render();
  }, '建立');
  return h('section', {},
    h('div', { class: 'page-head' }, h('h2', {}, '所有學校'), h('div', { class: 'spacer' }), h('button', { class: 'btn primary', onclick: add }, '＋ 新增學校')),
    orgs.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, ['學校', '允許網域', '會計年度起', '狀態', '建立時間'].map((t) => h('th', {}, t)))),
      h('tbody', {}, orgs.map((o) => h('tr', {}, h('td', {}, o.name), h('td', {}, o.allowed_domains), h('td', {}, `${o.fiscal_year_start_month} 月`),
        h('td', {}, o.is_active ? h('span', { class: 'pill ok' }, '啟用') : h('span', { class: 'pill off' }, '停用')), h('td', {}, fmtTime(o.created_at)))))))
      : h('div', { class: 'empty' }, h('h2', {}, '還沒有任何學校'), h('p', { class: 'muted' }, '按右上角「新增學校」建立第一所學校。')));
}

// ---------- 啟動 ----------
async function boot() {
  const cfg = await (await fetch('/api/config')).json();
  const fb = initializeApp(cfg.firebase);
  state.auth = getAuth(fb);
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account', ...(cfg.login_hint_domain ? { hd: cfg.login_hint_domain } : {}) });

  $('btn-login').onclick = async () => {
    $('login-error').hidden = true;
    try { await signInWithPopup(state.auth, provider); }
    catch (err) { if (err.code !== 'auth/popup-closed-by-user') { $('login-error').textContent = '登入失敗：' + (err.message || err.code); $('login-error').hidden = false; } }
  };
  $('btn-logout').onclick = () => signOut(state.auth);

  onAuthStateChanged(state.auth, async (user) => {
    $('boot').hidden = true;
    if (!user) { $('shell').hidden = true; $('login').hidden = false; return; }
    try {
      await loadMe();
      $('login').hidden = true; $('shell').hidden = false;
      render();
    } catch (err) {
      await signOut(state.auth);
      $('login-error').textContent = err.message; $('login-error').hidden = false;
    }
  });
}
boot().catch((err) => { $('boot').textContent = '系統載入失敗：' + err.message; });
