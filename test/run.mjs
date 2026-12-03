// 本機整合測試：用本機 D1 資料庫 + 自製 RSA 金鑰簽出的假登入憑證，跑過所有權限規則。
// 執行：npm test（每次都用全新的記憶體資料庫，並套用 migrations/ 裡所有檔案）
import { getPlatformProxy } from 'wrangler';
import { createApp } from '../src/app.js';
import { verifyFirebaseToken } from '../src/auth.js';
import { ensureSchema, MIGRATIONS } from '../src/schema.js';
import { readFileSync } from 'node:fs';
import { readXlsx } from '../public/xlsx.js';
import { parseLedger, finalize, classify, reportSheets } from '../public/gl-import.js';
import { writeXlsx } from '../public/xlsx-write.js';
import { templateSheets, parseCoaSheets, coaReportSheets, TEMPLATE_COLUMNS } from '../public/coa-import.js';
import { parsePartySheets, partyReportSheets, templateSheets as partyTemplateSheets } from '../public/party-import.js';

const PROJECT = 'test-project';
const { privateKey, publicKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']);
const { privateKey: rogueKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']);
const keys = new Map([['k1', publicKey]]);

const b64u = (buf) => Buffer.from(buf).toString('base64url');
async function token(email, { uid = 'uid-' + email, key = privateKey, aud = PROJECT, exp = 3600, verified = true, provider = 'google.com' } = {}) {
  const t = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1' }));
  const p = b64u(JSON.stringify({
    aud, iss: `https://securetoken.google.com/${aud}`, sub: uid, iat: t - 10, auth_time: t - 10, exp: t + exp,
    email, email_verified: verified, name: email.split('@')[0], firebase: { sign_in_provider: provider },
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(sig)}`;
}

const { env, dispose } = await getPlatformProxy({ persist: false });
// 資料表由 app 自動建立；這裡先跑一次並確認重跑不會出錯
await ensureSchema(env.DB);
const SA = 'boss@mail.thvs.tp.edu.tw';
const testEnv = { ...env, FIREBASE_PROJECT_ID: PROJECT, SUPER_ADMIN_EMAILS: SA };
const app = createApp({ verify: (t, p) => verifyFirebaseToken(t, p, async () => keys) });

async function call(method, path, tok, body) {
  const headers = {};
  if (tok) headers.authorization = `Bearer ${tok}`;
  if (body) headers['content-type'] = 'application/json';
  const res = await app(new Request('https://x' + path, { method, headers, body: body && JSON.stringify(body) }), testEnv);
  return { status: res.status, data: await res.json() };
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, extra !== undefined ? JSON.stringify(extra) : ''); }
}

const sa = await token(SA);
const adminT = await token('admin@mail.thvs.tp.edu.tw');
const accT = await token('acc@mail.thvs.tp.edu.tw');
const viewT = await token('view@mail.thvs.tp.edu.tw');

console.log('資料表自動建立');
const applied = (await env.DB.prepare('SELECT name FROM _app_migrations ORDER BY name').all()).results.map((r) => r.name);
check('所有版本都已套用', applied.join() === MIGRATIONS.map((m) => m.name).join(), applied);
check('資料表與觸發器都存在', (await env.DB.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name IN ('vouchers','gl_entries','gl_no_update','audit_log_no_delete')").first()).n === 4);

console.log('登入驗證');
check('沒登入 → 401', (await call('GET', '/api/me')).status === 401);
check('偽造簽章 → 401', (await call('GET', '/api/me', await token(SA, { key: rogueKey }))).status === 401);
check('別的 Firebase 專案 → 401', (await call('GET', '/api/me', await token(SA, { aud: 'other' }))).status === 401);
check('過期 → 401', (await call('GET', '/api/me', await token(SA, { exp: -3600 }))).status === 401);
check('email 未驗證 → 401', (await call('GET', '/api/me', await token(SA, { verified: false }))).status === 401);
check('非 Google 登入 → 401', (await call('GET', '/api/me', await token(SA, { provider: 'password' }))).status === 401);
check('不在名單的帳號 → 403', (await call('GET', '/api/me', adminT)).status === 403);
const meSA = await call('GET', '/api/me', sa);
check('平台管理員可登入', meSA.status === 200 && meSA.data.user.is_super_admin, meSA);

console.log('學校與科目表');
check('非網域格式被擋', (await call('POST', '/api/orgs', sa, { name: 'X', allowed_domains: 'not a domain' })).status === 400);
const created = await call('POST', '/api/orgs', sa, {
  name: '大華高中', short_name: '大華', allowed_domains: 'mail.thvs.tp.edu.tw', admin_email: 'admin@mail.thvs.tp.edu.tw' });
check('建立學校並套用科目範本', created.status === 201 && created.data.seeded_accounts > 90, created);
const org = created.data.org.id;
const other = (await call('POST', '/api/orgs', sa, { name: '別的學校', allowed_domains: 'other.edu.tw' })).data.org.id;

const accts = (await call('GET', `/api/orgs/${org}/accounts`, adminT)).data;
const byCode = Object.fromEntries(accts.map((a) => [a.code, a]));
check('科目層級正確（1101 在第 3 層、上層是 11）', byCode['1101'].level === 3 && byCode['1101'].parent_id === byCode['11'].id);
check('累計折舊是貸方餘額', byCode['1307'].normal_balance === 'credit' && byCode['1307'].category === 'asset');

console.log('成員與角色');
check('管理員新增會計', (await call('POST', `/api/orgs/${org}/members`, adminT, { email: 'acc@mail.thvs.tp.edu.tw', role: 'accountant' })).status === 201);
check('管理員新增檢視者', (await call('POST', `/api/orgs/${org}/members`, adminT, { email: 'VIEW@mail.thvs.tp.edu.tw', role: 'viewer' })).status === 201);
check('不能加入別的網域', (await call('POST', `/api/orgs/${org}/members`, adminT, { email: 'x@gmail.com', role: 'viewer' })).status === 400);
check('重複加入 → 409', (await call('POST', `/api/orgs/${org}/members`, adminT, { email: 'acc@mail.thvs.tp.edu.tw', role: 'viewer' })).status === 409);
check('會計不能管理成員', (await call('GET', `/api/orgs/${org}/members`, accT)).status === 403);
const adminId = (await call('GET', '/api/me', adminT)).data.user.id;
check('不能停用最後一位管理員', (await call('PATCH', `/api/orgs/${org}/members/${adminId}`, adminT, { role: 'viewer' })).status === 400);
check('同 email 但不同登入身分 → 403', (await call('GET', '/api/me', await token('admin@mail.thvs.tp.edu.tw', { uid: 'impostor' }))).status === 403);

console.log('學校之間的資料隔離');
check('A 校管理員看不到 B 校科目', (await call('GET', `/api/orgs/${other}/accounts`, adminT)).status === 403);
check('A 校管理員看不到 B 校資料', (await call('GET', `/api/orgs/${other}`, adminT)).status === 403);
const meAdmin = (await call('GET', '/api/me', adminT)).data;
check('/api/me 只列出自己的學校', meAdmin.orgs.length === 1 && meAdmin.orgs[0].id === org);
check('B 校科目 id 不能從 A 校修改', (await call('PATCH', `/api/orgs/${org}/accounts/${
  (await call('GET', `/api/orgs/${other}/accounts`, sa)).data[5].id}`, adminT, { name: 'hack' })).status === 404);

console.log('科目維護');
check('檢視者可以看科目', (await call('GET', `/api/orgs/${org}/accounts`, viewT)).status === 200);
check('檢視者不能新增科目', (await call('POST', `/api/orgs/${org}/accounts`, viewT, { code: '110201', name: 'x', parent_id: byCode['1102'].id })).status === 403);
const newAcc = await call('POST', `/api/orgs/${org}/accounts`, accT, { code: '110201', name: '台灣銀行活存', parent_id: byCode['1102'].id });
check('會計新增子科目', newAcc.status === 201 && newAcc.data.level === 4 && newAcc.data.category === 'asset', newAcc);
const after = Object.fromEntries((await call('GET', `/api/orgs/${org}/accounts`, accT)).data.map((a) => [a.code, a]));
check('上層 1102 自動變成統制科目', after['1102'].is_postable === 0);
check('代碼前綴不符被擋', (await call('POST', `/api/orgs/${org}/accounts`, accT, { code: '2199', name: 'x', parent_id: byCode['1102'].id })).status === 400);
check('代碼重複被擋', (await call('POST', `/api/orgs/${org}/accounts`, accT, { code: '110201', name: 'x', parent_id: byCode['1102'].id })).status === 409);
check('不能改代碼', (await call('PATCH', `/api/orgs/${org}/accounts/${newAcc.data.id}`, accT, { code: '110299' })).status === 400);
check('有子科目時不能停用上層', (await call('PATCH', `/api/orgs/${org}/accounts/${byCode['1102'].id}`, accT, { is_active: false })).status === 400);
check('可以停用明細科目', (await call('PATCH', `/api/orgs/${org}/accounts/${newAcc.data.id}`, accT, { is_active: false })).status === 200);
check('五大類不能停用', (await call('PATCH', `/api/orgs/${org}/accounts/${byCode['5'].id}`, sa, { is_active: false })).status === 400);
check('學校管理員不能改允許網域', (await call('PATCH', `/api/orgs/${org}`, adminT, { allowed_domains: 'gmail.com' })).status === 403);

console.log('稽核紀錄');
const audit = await call('GET', `/api/orgs/${org}/audit`, adminT);
check('每個動作都有紀錄', audit.status === 200 && audit.data.length >= 7, audit.data.length);
check('紀錄記下操作者', audit.data.some((r) => r.actor_email === 'acc@mail.thvs.tp.edu.tw' && r.entity === 'account'));
check('檢視者不能看稽核紀錄', (await call('GET', `/api/orgs/${org}/audit`, viewT)).status === 403);
let blocked = false;
try { await env.DB.prepare('UPDATE audit_log SET action = ?').bind('x').run(); } catch { blocked = true; }
check('資料庫層禁止修改稽核紀錄', blocked);
blocked = false;
try { await env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(newAcc.data.id).run(); } catch { blocked = true; }
check('資料庫層禁止刪除科目', blocked);

console.log('傳票：草稿與送審');
const cashT = await token('cash@mail.thvs.tp.edu.tw');
const apprT = await token('appr@mail.thvs.tp.edu.tw');
await call('POST', `/api/orgs/${org}/members`, adminT, { email: 'cash@mail.thvs.tp.edu.tw', role: 'cashier' });
await call('POST', `/api/orgs/${org}/members`, adminT, { email: 'appr@mail.thvs.tp.edu.tw', role: 'approver' });
const C = byCode; const V = `/api/orgs/${org}/vouchers`;
const tuition = { voucher_type: 'receipt', voucher_date: '2026-09-05', description: '收一年級學費', counterparty: '學生家長',
  lines: [{ account_id: C['1101'].id, debit: 50000 }, { account_id: C['4101'].id, credit: 50000, memo: '一年甲班' }] };
check('檢視者不能製票', (await call('POST', V, viewT, tuition)).status === 403);
check('主管不能製票', (await call('POST', V, apprT, tuition)).status === 403);
check('統制科目不能記帳', (await call('POST', V, cashT, { ...tuition, lines: [{ account_id: C['11'].id, debit: 1 }, { account_id: C['4101'].id, credit: 1 }] })).status === 400);
check('停用科目不能記帳', (await call('POST', V, cashT, { ...tuition, lines: [{ account_id: newAcc.data.id, debit: 1 }, { account_id: C['4101'].id, credit: 1 }] })).status === 400);
check('B 校科目不能用在 A 校傳票', (await call('POST', V, cashT, { ...tuition, lines: [{ account_id: (await call('GET', `/api/orgs/${other}/accounts`, sa)).data.find((a) => a.code === '1101').id, debit: 1 }, { account_id: C['4101'].id, credit: 1 }] })).status === 400);
check('同一行借貸都填被擋', (await call('POST', V, cashT, { ...tuition, lines: [{ account_id: C['1101'].id, debit: 5, credit: 5 }] })).status === 400);
check('小數金額被擋', (await call('POST', V, cashT, { ...tuition, lines: [{ account_id: C['1101'].id, debit: 10.5 }] })).status === 400);
check('不存在的日期被擋', (await call('POST', V, cashT, { ...tuition, voucher_date: '2026-02-30' })).status === 400);
const d1 = await call('POST', V, cashT, { ...tuition, lines: [{ account_id: C['1101'].id, debit: 50000 }, { account_id: C['4101'].id, credit: 48000 }] });
check('出納可以存不平衡的草稿', d1.status === 201 && d1.data.status === 'draft' && d1.data.number === null, d1);
check('學年度計算正確（2026/9 → 115 學年度）', d1.data.fiscal_year === 115);
const s1 = await call('POST', `${V}/${d1.data.id}/submit`, cashT, {});
check('借貸不平衡不能送審', s1.status === 400 && s1.data.error.includes('相差 2,000'), s1);
const u1 = await call('PATCH', `${V}/${d1.data.id}`, accT, { lines: tuition.lines });
check('會計可以修改草稿', u1.status === 200 && u1.data.total === 50000 && u1.data.lines.length === 2, u1);
check('收入傳票有借記現金，不出現提醒', u1.data.warnings.length === 0);
check('出納送審', (await call('POST', `${V}/${d1.data.id}/submit`, cashT, {})).data.status === 'submitted');
check('送審後不能修改', (await call('PATCH', `${V}/${d1.data.id}`, cashT, { description: 'x' })).status === 409);

console.log('傳票：核准過帳');
check('出納不能過帳', (await call('POST', `${V}/${d1.data.id}/post`, cashT, {})).status === 403);
const rj = await call('POST', `${V}/${d1.data.id}/reject`, apprT, { reason: '請附收據' });
check('主管退回，傳票回到草稿並記下原因', rj.data.status === 'draft' && rj.data.reject_reason === '請附收據', rj);
await call('POST', `${V}/${d1.data.id}/submit`, cashT, {});
const myOwn = await call('POST', V, adminT, { ...tuition, description: '管理員自己製票' });
await call('POST', `${V}/${myOwn.data.id}/submit`, adminT, {});
check('製票人不能核准自己的傳票', (await call('POST', `${V}/${myOwn.data.id}/post`, adminT, {})).status === 403);
const p1 = await call('POST', `${V}/${d1.data.id}/post`, apprT, {});
check('主管核准過帳並產生編號', p1.status === 200 && p1.data.status === 'posted' && p1.data.number === '115-收-00001', p1.data);
check('重複過帳被擋', (await call('POST', `${V}/${d1.data.id}/post`, apprT, {})).status === 409);
const gl = (await env.DB.prepare('SELECT SUM(debit) d, SUM(credit) c, COUNT(*) n FROM gl_entries WHERE voucher_id = ?').bind(d1.data.id).first());
check('總分類帳寫入兩筆且借貸平衡', gl.n === 2 && gl.d === 50000 && gl.c === 50000, gl);
const p2 = await call('POST', `${V}/${myOwn.data.id}/post`, apprT, {});
check('同類傳票連號', p2.data.number === '115-收-00002', p2.data);
const pay = await call('POST', V, cashT, { voucher_type: 'payment', voucher_date: '2027-07-31', description: '付水電費',
  lines: [{ account_id: C['1101'].id, debit: 3000 }, { account_id: C['2104'].id, credit: 3000 }] });
check('支出傳票沒貸記現金會提醒', pay.data.warnings.some((w) => w.startsWith('支出傳票')));
await call('POST', `${V}/${pay.data.id}/submit`, cashT, {});
check('不同種類各自編號（2027/7 仍是 115 學年度）', (await call('POST', `${V}/${pay.data.id}/post`, apprT, {})).data.number === '115-支-00001');

console.log('傳票：不可竄改與沖銷');
check('已過帳不能修改', (await call('PATCH', `${V}/${d1.data.id}`, accT, { description: '改看看' })).status === 409);
check('已過帳不能作廢', (await call('POST', `${V}/${d1.data.id}/void`, accT, { reason: 'x' })).status === 409);
const dbBlock = async (sql, ...args) => { try { await env.DB.prepare(sql).bind(...args).run(); return false; } catch { return true; } };
check('資料庫層禁止改已過帳傳票的金額', await dbBlock('UPDATE vouchers SET total = 1 WHERE id = ?', d1.data.id));
check('資料庫層禁止改已過帳傳票的分錄', await dbBlock('UPDATE voucher_lines SET debit = 1 WHERE voucher_id = ?', d1.data.id));
check('資料庫層禁止刪除傳票', await dbBlock('DELETE FROM vouchers WHERE id = ?', d1.data.id));
check('資料庫層禁止修改總分類帳', await dbBlock('UPDATE gl_entries SET debit = 0'));
check('資料庫層禁止刪除總分類帳', await dbBlock('DELETE FROM gl_entries'));
check('資料庫層禁止草稿直接寫入總分類帳', await dbBlock(
  `INSERT INTO gl_entries (org_id, voucher_id, voucher_line_id, account_id, entry_date, fiscal_year, debit) VALUES (?,?,?,?,?,?,?)`,
  org, pay.data.id, 'fake', C['1101'].id, '2026-01-01', 115, 1));
check('會計不能沖銷', (await call('POST', `${V}/${d1.data.id}/reverse`, accT, { reason: '金額錯誤' })).status === 403);
check('沖銷必須寫原因', (await call('POST', `${V}/${d1.data.id}/reverse`, apprT, {})).status === 400);
const rv = await call('POST', `${V}/${d1.data.id}/reverse`, apprT, { reason: '金額錯誤', voucher_date: '2026-09-10' });
check('沖銷產生借貸相反的新傳票', rv.status === 200 && rv.data.reversal.status === 'posted'
  && rv.data.reversal.lines[0].credit === 50000 && rv.data.reversal.lines[1].debit === 50000 && rv.data.reversal.reversal_of_id === d1.data.id, rv.data);
check('原傳票標記為已沖銷', rv.data.original.status === 'reversed' && rv.data.original.reversed_by_number === rv.data.reversal.number);
check('沖銷傳票也編號', rv.data.reversal.number === '115-收-00003');
check('不能重複沖銷', (await call('POST', `${V}/${d1.data.id}/reverse`, apprT, { reason: 'again' })).status === 409);
check('沖銷傳票不能再沖銷', (await call('POST', `${V}/${rv.data.reversal.id}/reverse`, apprT, { reason: 'x' })).status === 409);
const bal = await env.DB.prepare('SELECT SUM(debit) - SUM(credit) AS b FROM gl_entries WHERE account_id = ?').bind(C['4101'].id).first();
check('沖銷後學費收入只剩第二張（50,000）', bal.b === -50000, bal);
check('資料庫層禁止把已沖銷改回已過帳', await dbBlock(`UPDATE vouchers SET status='posted', reversed_by_id=NULL WHERE id = ?`, d1.data.id));

console.log('傳票：作廢、查詢與隔離');
const dv = await call('POST', V, cashT, { ...tuition, description: '打錯的草稿' });
check('草稿作廢需要原因', (await call('POST', `${V}/${dv.data.id}/void`, cashT, {})).status === 400);
check('草稿可以作廢', (await call('POST', `${V}/${dv.data.id}/void`, cashT, { reason: '重複輸入' })).data.status === 'void');
check('作廢後不能送審', (await call('POST', `${V}/${dv.data.id}/submit`, cashT, {})).status === 409);
const lst = await call('GET', `${V}?status=posted,reversed`, viewT);
check('檢視者可以查傳票', lst.status === 200 && lst.data.length === 4, lst.data.length);
check('可以用摘要搜尋', (await call('GET', `${V}?q=水電`, viewT)).data.length === 1);
check('A 校看不到 B 校傳票', (await call('GET', `/api/orgs/${other}/vouchers`, accT)).status === 403);
check('換學校網址讀不到別校傳票', (await call('GET', `/api/orgs/${other}/vouchers/${d1.data.id}`, sa)).status === 404);
const det = await call('GET', `${V}/${d1.data.id}`, viewT);
check('傳票歷程完整（新增、修改、送審、退回、送審、過帳、沖銷）',
  det.data.history.map((h) => h.action).join(',') === 'create,update,submit,reject,submit,post,reverse', det.data.history.map((h) => h.action));

console.log('科目與傳票的連動');
check('用過的科目不能再加子科目', (await call('POST', `/api/orgs/${org}/accounts`, accT, { code: '410101', name: 'x', parent_id: C['4101'].id })).status === 400);
check('用過的科目不能改成統制科目', (await call('PATCH', `/api/orgs/${org}/accounts/${C['2104'].id}`, accT, { is_postable: false })).status === 400);
check('有餘額的科目不能停用', (await call('PATCH', `/api/orgs/${org}/accounts/${C['1101'].id}`, accT, { is_active: false })).status === 400);
check('可以關閉「製票人不得核准」', (await call('PATCH', `/api/orgs/${org}`, adminT, { require_separate_approver: false })).data.require_separate_approver === 0);
const solo = await call('POST', V, adminT, { ...tuition, voucher_type: 'transfer', lines: [{ account_id: C['2104'].id, debit: 100 }, { account_id: C['2103'].id, credit: 100 }] });
await call('POST', `${V}/${solo.data.id}/submit`, adminT, {});
check('關閉後管理員可以核准自己的傳票', (await call('POST', `${V}/${solo.data.id}/post`, adminT, {})).data.number === '115-轉-00001');

console.log('同時操作');
const race = await call('POST', V, cashT, { ...tuition, description: '同時核准測試' });
await call('POST', `${V}/${race.data.id}/submit`, cashT, {});
const posts = await Promise.all([call('POST', `${V}/${race.data.id}/post`, apprT, {}), call('POST', `${V}/${race.data.id}/post`, adminT, {})]);
const glRace = await env.DB.prepare('SELECT COUNT(*) n FROM gl_entries WHERE voucher_id = ?').bind(race.data.id).first();
check('兩人同時核准，只會過帳一次', posts.filter((r) => r.status === 200).length === 1 && glRace.n === 2, posts.map((r) => r.status));
const revs = await Promise.all([call('POST', `${V}/${race.data.id}/reverse`, apprT, { reason: 'a' }), call('POST', `${V}/${race.data.id}/reverse`, adminT, { reason: 'b' })]);
const nRev = await env.DB.prepare('SELECT COUNT(*) n FROM vouchers WHERE reversal_of_id = ?').bind(race.data.id).first();
check('兩人同時沖銷，只會沖銷一次', revs.filter((r) => r.status === 200).length === 1 && nRev.n === 1, revs.map((r) => [r.status, r.data.error]));

console.log('報表');
const old = await call('POST', V, adminT, { voucher_type: 'receipt', voucher_date: '2026-03-02', description: '上學年度的雜費收入',
  lines: [{ account_id: C['1101'].id, debit: 7000 }, { account_id: C['4102'].id, credit: 7000 }] });
await call('POST', `${V}/${old.data.id}/submit`, adminT, {});
check('上學年度傳票編號（114）', (await call('POST', `${V}/${old.data.id}/post`, adminT, {})).data.number === '114-收-00001');
const RP = `/api/orgs/${org}/reports`;
const fys = await call('GET', `${RP}/fiscal-years`, viewT);
const y115 = fys.data.years.find((y) => y.fiscal_year === 115);
check('學年度清單與起訖日期正確', y115 && y115.from === '2026-08-01' && y115.to === '2027-07-31' && fys.data.years.some((y) => y.fiscal_year === 114), fys.data);
const tb = await call('GET', `${RP}/trial-balance?from=2026-08-01&to=2027-07-31`, viewT);
check('檢視者可以看試算表', tb.status === 200, tb.data);
const T = Object.fromEntries(tb.data.rows.filter((r) => r.id).map((r) => [r.code, r]));
check('試算表借貸平衡', tb.data.balanced && tb.data.totals.closing_debit === tb.data.totals.closing_credit, tb.data.totals);
check('資產科目期初延續上學年度（現金期初 7,000）', T['1101'].opening === 7000, T['1101']);
check('收益科目每學年度重新起算（雜費期初 0）', T['4102'].opening === 0 && T['4102'].closing === 0, T['4102']);
const virt = tb.data.rows.find((r) => r.is_virtual);
check('上學年度收支差額列為累計餘絀', virt && virt.closing === -7000, virt);
check('沖銷後學費收入期末 = 貸方 50,000', T['4101'].closing === -50000, T['4101']);
const kids41 = tb.data.rows.filter((r) => r.parent_id === T['41'].id).reduce((t, r) => t + r.closing, 0);
check('統制科目 = 子科目合計', T['41'].closing === kids41 && T['4'].closing === tb.data.rows.filter((r) => r.parent_id === T['4'].id).reduce((t, r) => t + r.closing, 0));
check('跨學年度的區間被擋', (await call('GET', `${RP}/trial-balance?from=2026-03-01&to=2026-09-30`, viewT)).status === 400);
check('日期錯誤被擋', (await call('GET', `${RP}/trial-balance?from=2026-02-30&to=2026-09-30`, viewT)).status === 400);
const tbMid = await call('GET', `${RP}/trial-balance?from=2026-09-06&to=2026-09-30`, viewT);
check('期中區間的試算表也平衡', tbMid.data.balanced, tbMid.data.totals);
const lg = await call('GET', `${RP}/ledger?account_id=${C['1101'].id}&from=2026-08-01&to=2027-07-31`, viewT);
check('總分類帳期初、期末和試算表一致', lg.status === 200 && lg.data.opening === 7000 && lg.data.closing === T['1101'].closing, [lg.data.opening, lg.data.closing, T['1101'].closing]);
check('總分類帳逐筆餘額正確', lg.data.entries.at(-1).balance === lg.data.closing && lg.data.entries.every((e) => e.number));
const lg11 = await call('GET', `${RP}/ledger?account_id=${C['21'].id}&from=2026-08-01&to=2027-07-31`, viewT);
check('統制科目的總分類帳包含所有子科目', lg11.data.closing === T['21'].closing && new Set(lg11.data.entries.map((e) => e.code)).size >= 2, lg11.data.closing);
const lgMid = await call('GET', `${RP}/ledger?account_id=${C['4101'].id}&from=2026-09-06&to=2027-07-31`, viewT);
check('收益科目期中查詢的期初只算本學年度', lgMid.data.opening === T['4101'].closing - lgMid.data.debit + lgMid.data.credit, lgMid.data);
const jn = await call('GET', `${RP}/journal?from=2026-08-01&to=2027-07-31`, viewT);
check('日記帳借貸合計相等', jn.status === 200 && jn.data.debit === jn.data.credit && jn.data.debit > 0, [jn.data.debit, jn.data.credit]);
check('日記帳包含沖銷傳票、不含草稿', jn.data.vouchers.some((v) => v.reversal_of_id) && jn.data.vouchers.every((v) => ['posted', 'reversed'].includes(v.status)));
check('日記帳依日期排序', jn.data.vouchers.every((v, i, a) => !i || a[i - 1].voucher_date <= v.voucher_date));
check('日記帳金額等於試算表本期發生額', jn.data.debit === tb.data.totals.debit);
check('A 校看不到 B 校報表', (await call('GET', `/api/orgs/${other}/reports/trial-balance?from=2026-08-01&to=2027-07-31`, accT)).status === 403);
check('不能查別校的科目明細', (await call('GET', `${RP}/ledger?account_id=${(await call('GET', `/api/orgs/${other}/accounts`, sa)).data[3].id}&from=2026-08-01&to=2027-07-31`, viewT)).status === 400);

console.log('四大財務報表');
{
  const fo = (await call('POST', '/api/orgs', sa, { name: '四表測試高中', allowed_domains: 'mail.thvs.tp.edu.tw', admin_email: 'admin@mail.thvs.tp.edu.tw' })).data.org.id;
  await call('PATCH', `/api/orgs/${fo}`, adminT, { require_separate_approver: false });
  await call('POST', `/api/orgs/${fo}/members`, adminT, { email: 'view@mail.thvs.tp.edu.tw', role: 'viewer' });
  const A = Object.fromEntries((await call('GET', `/api/orgs/${fo}/accounts`, adminT)).data.map((a) => [a.code, a.id]));
  const post = async (date, dr, cr, amt) => {
    const v = await call('POST', `/api/orgs/${fo}/vouchers`, adminT, { voucher_type: 'transfer', voucher_date: date, description: `${dr}/${cr}`,
      lines: [{ account_id: A[dr], debit: amt }, { account_id: A[cr], credit: amt }] });
    await call('POST', `/api/orgs/${fo}/vouchers/${v.data.id}/submit`, adminT, {});
    return call('POST', `/api/orgs/${fo}/vouchers/${v.data.id}/post`, adminT, {});
  };
  await post('2026-03-01', '1101', '3101', 1000000); // 114 學年度：創校基金
  await post('2026-03-02', '1101', '4101', 50000);   // 114 學年度：收支差額（尚未結轉）
  await post('2026-08-10', '1102', '4101', 300000);  // 學費
  await post('2026-08-20', '1304', '1102', 120000);  // 買設備（投資活動）
  await post('2026-09-01', '5202', '1101', 80000);   // 教學業務費（營業成本）
  await post('2026-09-05', '5102', '2104', 30000);   // 行政業務費，尚未付款（應付費用）
  await post('2026-09-10', '5204', '1307', 10000);   // 折舊
  await post('2026-09-15', '1101', '4601', 5000);    // 利息收入（業外）
  await post('2026-09-20', '1102', '2201', 200000);  // 長期借款（籌資）
  await post('2026-09-25', '1105', '4102', 40000);   // 雜費尚未收現（應收帳款）
  await post('2026-09-28', '5701', '1101', 2000);    // 利息費用（業外）
  const last = await post('2026-09-30', '1102', '3201', 25000); // 捐贈公積
  check('四表測試傳票都已過帳', last.status === 200, last.data);
  const FS = `/api/orgs/${fo}/reports/financial-statements`;
  const fs = await call('GET', `${FS}?from=2026-08-01&to=2026-09-30`, viewT);
  check('檢視者可以看四大報表', fs.status === 200, fs.data);
  const { income_statement: is, balance_sheet: bs, cash_flow: cf, equity_changes: ec } = fs.data;
  check('損益表：營業收入 340,000、營業成本 90,000、毛利 250,000', is.revenue.total === 340000 && is.cost.total === 90000 && is.gross_profit === 250000, [is.revenue.total, is.cost.total, is.gross_profit]);
  check('損益表：營業費用 30,000、營業利益 220,000', is.opex.total === 30000 && is.operating_income === 220000);
  check('損益表：業外收支 ± 後稅前餘絀 223,000、本期餘絀 223,000', is.other_income.total === 5000 && is.other_expense.total === 2000 && is.pre_tax_income === 223000 && is.net_income === 223000, is.net_income);
  check('損益表：毛利率 73.53%', is.ratios.gross_margin === 0.7353, is.ratios);
  const bc = bs.closing;
  check('資產負債表：期末資產 1,528,000 = 負債 230,000 + 淨值 1,298,000', bc.asset.total === 1528000 && bc.liability.total === 230000 && bc.equity.total === 1298000 && bc.balanced, [bc.asset.total, bc.liability.total, bc.equity.total]);
  check('資產負債表：累計折舊列為資產減項', bc.asset.groups.flatMap((g) => g.lines).find((l) => l.code === '1307')?.amount === -10000);
  check('資產負債表：以前學年度與本學年度餘絀分開列', bc.equity.groups.flatMap((g) => g.lines).filter((l) => l.virtual).map((l) => l.amount).join() === '50000,223000');
  check('資產負債表：期初（開始日前一天）也平衡，淨值 1,050,000', bs.opening.date === '2026-07-31' && bs.opening.balanced && bs.opening.equity.total === 1050000, bs.opening.equity.total);
  check('資產負債表：流動比率', bc.ratios.current_ratio === Math.round((1418000 / 30000) * 10000) / 10000, bc.ratios);
  check('現金流量表：營業 223,000、投資 −120,000、籌資 225,000', cf.operating.total === 223000 && cf.investing.total === -120000 && cf.financing.total === 225000, [cf.operating.total, cf.investing.total, cf.financing.total]);
  check('現金流量表：折舊加回、應收增加扣除、應付增加加回', cf.operating.lines.some((l) => l.amount === 10000 && /折舊/.test(l.name)) && cf.operating.lines.some((l) => l.code === '1105' && l.amount === -40000) && cf.operating.lines.some((l) => l.code === '2104' && l.amount === 30000));
  check('現金流量表：期初現金 1,050,000 + 淨增 328,000 = 期末 1,378,000', cf.opening_cash === 1050000 && cf.net_change === 328000 && cf.closing_cash === 1378000 && cf.reconciled, [cf.opening_cash, cf.net_change, cf.closing_cash]);
  const ER = Object.fromEntries(ec.rows.map((r) => [r.key, r]));
  check('權益變動表：期初 1,050,000、本期餘絀 223,000、增加 25,000、期末 1,298,000', ER.opening.total === 1050000 && ER.net_income.total === 223000 && ER.increase.total === 25000 && ER.closing.total === 1298000, ec.rows.map((r) => r.total));
  check('權益變動表：基金、公積、累積餘絀各欄正確', ER.closing.values.fund === 1000000 && ER.closing.values.reserve === 25000 && ER.closing.values.retained === 273000);
  check('四表勾稽全部通過', fs.data.checks.every((c) => c.ok) && fs.data.checks.length === 4, fs.data.checks);
  // 自行結轉收支到累積餘絀：總數不變、報表照樣平衡
  await post('2026-09-30', '4101', '3301', 50000);
  const fs2 = (await call('GET', `${FS}?from=2026-08-01&to=2026-09-30`, viewT)).data;
  check('自行結轉後四表仍勾稽、期末淨值不變', fs2.checks.every((c) => c.ok) && fs2.balance_sheet.closing.equity.total === 1298000 && fs2.cash_flow.net_change === 328000, fs2.checks);
  const fsY = (await call('GET', `${FS}?from=2025-08-01&to=2027-07-31`, viewT)).data;
  check('跨學年度的區間也勾稽', fsY.checks.every((c) => c.ok) && fsY.cash_flow.opening_cash === 0, fsY.checks);
  check('四表：開始日晚於結束日被擋', (await call('GET', `${FS}?from=2026-09-30&to=2026-08-01`, viewT)).status === 400);
  check('四表：A 校看不到 B 校', (await call('GET', `/api/orgs/${other}/reports/financial-statements?from=2026-08-01&to=2026-09-30`, viewT)).status === 403);
  const fsMain = (await call('GET', `${RP}/financial-statements?from=2026-08-01&to=2027-07-31`, viewT)).data;
  check('有沖銷傳票的學校，四表也全部勾稽', fsMain.checks.every((c) => c.ok), fsMain.checks);
}

console.log('從原系統匯入總分類帳');
{
  const buf = readFileSync(new URL('./fixtures/sample-old-gl.xlsx', import.meta.url));
  const parsed = parseLedger(await readXlsx(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)));
  check('讀得到 Excel 裡的 12 個科目', parsed.accounts.length === 12, parsed.accounts.map((a) => a.code));
  check('跨頁的科目接得起來、每筆餘額都和原系統一致', parsed.accounts.every((a) => !a.mismatches) && !parsed.problems.length, parsed.problems);
  check('讀到資料期間 114/08/01～115/07/31', parsed.period.from === '2025-08-01' && parsed.period.to === '2026-07-31');
  check('欄位標題錯位也能正確分出種類和摘要', parsed.vouchers.find((v) => v.number === 'DHS11409100015')?.lines[0].memo === '活存轉入支存/日後業務支用');
  check('依傳票號碼把分錄組回完整傳票', parsed.vouchers.length === 26 && parsed.vouchers.every((v) => v.debit === v.credit));
  check('認得出年底「結轉下期」傳票', parsed.vouchers.filter((v) => v.closing).length === 1);
  const fin = finalize(parsed);
  check('略過結轉下期後，所有傳票都平衡', fin.skipped === 1 && !fin.unbalanced.length && fin.openingBalanced);

  const IMP = 'imp@mail.thvs.tp.edu.tw';
  const impT = await token(IMP);
  const o = await call('POST', '/api/orgs', sa, { name: '匯入測試學校', allowed_domains: 'mail.thvs.tp.edu.tw', admin_email: IMP });
  const oid = o.data.org.id; const IP = `/api/orgs/${oid}/imports`;
  await call('POST', `/api/orgs/${oid}/members`, impT, { email: 'acc@mail.thvs.tp.edu.tw', role: 'accountant' });
  const accts = parsed.accounts.map((a) => ({ code: a.code, name: a.name, has_lines: a.line_count > 0 && !a.summary, summary: a.summary }));
  check('會計不能匯入（匯入會直接過帳）', (await call('POST', `${IP}/plan`, accT, { accounts: accts })).status === 403);
  const pl = await call('POST', `${IP}/plan`, impT, { accounts: accts, numbers: fin.vouchers.map((v) => v.number) });
  check('科目對照：新增 7、改名 1、沿用 4', pl.status === 200 && pl.data.counts.create === 7 && pl.data.counts.rename === 1 && pl.data.counts.exists === 4, pl.data.counts);
  check('新科目放在代碼開頭相同的上層底下', pl.data.items.find((x) => x.code === '1102101').parent_code === '1102' && pl.data.items.find((x) => x.code === '52021').parent_code === '5202');
  check('上層原本的明細科目會改成統制科目', ['1101', '1102', '2103', '4101', '5103', '5202'].every((c) => pl.data.to_control.some((x) => x.code === c)), pl.data.to_control);
  check('一開始沒有重複的傳票', pl.data.duplicates.length === 0 && !pl.data.errors.length);

  const openings = parsed.accounts.map((a) => ({ code: a.code, amount: a.opening }));
  const mkBatch = (extra = {}) => call('POST', IP, impT, { mode: 'full', source_name: 'sample.xlsx', accounts: accts, period_from: parsed.period.from, period_to: parsed.period.to,
    openings, expected: fin.expected, line_count: fin.lineCount, skipped_closing: fin.skipped, ...extra });
  const upload = async (bid, vouchers, size = 20) => {
    let seq = 0; let chunk = []; let n = 0; const res = [];
    const flush = async () => { if (!chunk.length) return; res.push(await call('POST', `${IP}/${bid}/lines`, impT, { start_seq: seq, vouchers: chunk })); seq += n; chunk = []; n = 0; };
    for (const v of vouchers) { if (n + v.lines.length > size) await flush(); chunk.push({ number: v.number, date: v.date, voucher_type: v.voucher_type, description: v.description, lines: v.lines }); n += v.lines.length; }
    await flush();
    return res;
  };
  check('上期結餘不平衡也可以建立匯入批次（確認時不建立期初開帳、列入問題報告）', (await mkBatch({ openings: [...openings.slice(1), { code: openings[0].code, amount: openings[0].amount + 1 }] })).status === 201);
  const b1 = await mkBatch();
  check('建立匯入批次', b1.status === 201, b1.data);
  const half = await upload(b1.data.id, fin.vouchers.slice(0, 10));
  check('分段上傳分錄', half.every((r) => r.status === 200), half.map((r) => r.data));
  check('還沒傳完不能確認匯入', (await call('POST', `${IP}/${b1.data.id}/commit`, impT, {})).status === 409);
  const unbal = await call('POST', `${IP}/${b1.data.id}/lines`, impT, { start_seq: 40, vouchers: [{ number: 'BAD1', date: '2025-09-01', voucher_type: 'transfer', description: 'x', lines: [{ code: '5201', debit: 10 }, { code: '11011', credit: 9 }] }] });
  check('不平衡的傳票上傳時就擋下', unbal.status === 400, unbal.data);
  await upload(b1.data.id, fin.vouchers);
  const [c1, c2] = await Promise.all([call('POST', `${IP}/${b1.data.id}/commit`, impT, {}), call('POST', `${IP}/${b1.data.id}/commit`, impT, {})]);
  const ok = [c1, c2].find((r) => r.status === 200);
  check('同時按兩次確認只會匯入一次', !!ok && [c1, c2].filter((r) => r.status === 200).length === 1, [c1.status, c2.status, c1.data, c2.data]);
  check('匯入 25 張傳票加 1 張期初開帳傳票', ok?.data.vouchers === 26 && !!ok.data.opening_voucher, ok?.data);
  check('匯入後核對：每個科目餘額都和原系統一致', ok?.data.verify.checked === 12 && ok.data.verify.matched === 12, ok?.data.verify);

  const AC = Object.fromEntries((await call('GET', `/api/orgs/${oid}/accounts`, impT)).data.map((a) => [a.code, a]));
  check('科目依原系統建好（含名稱）', AC['1102101']?.name === '支票存款-範例銀行(支)#1234' && AC['1303'].name === '房屋及建築物' && AC['1102'].is_postable === 0);
  const tb = await call('GET', `/api/orgs/${oid}/reports/trial-balance?from=2025-08-01&to=2026-07-31`, impT);
  const TB = Object.fromEntries(tb.data.rows.map((r) => [r.code, r]));
  check('114 學年度試算表平衡', tb.data.balanced, tb.data.totals);
  check('期初餘額出現在試算表的期初欄', TB['1102201'].opening === 2000000 && TB['3101'].opening === -20000000);
  check('期末餘額和原系統結轉前一致', TB['1102201'].closing === fin.expected.find((e) => e.code === '1102201').closing && TB['41011'].closing === -9450000);
  const tb115 = await call('GET', `/api/orgs/${oid}/reports/trial-balance?from=2026-08-01&to=2027-07-31`, impT);
  const T5 = Object.fromEntries(tb115.data.rows.map((r) => [r.code, r]));
  check('115 學年度自動接上：資產延續、收支歸零', tb115.data.balanced && T5['1102201'].opening === TB['1102201'].closing && T5['41011'].opening === 0, [T5['1102201'].opening, T5['41011'].opening]);
  const vl = await call('GET', `/api/orgs/${oid}/vouchers?status=posted&q=DHS11409100015`, impT);
  check('匯入的傳票保留原系統號碼、狀態是已過帳', vl.data.length === 1 && vl.data[0].import_batch_id);
  const vd = await call('GET', `/api/orgs/${oid}/vouchers/${vl.data[0].id}`, impT);
  check('傳票上看得到是哪個檔案匯入的', vd.data.import_source === 'sample.xlsx' && vd.data.lines.length === 2);
  let blocked = 0;
  for (const sql of [`DELETE FROM vouchers WHERE id = '${vl.data[0].id}'`, `DELETE FROM gl_entries WHERE voucher_id = '${vl.data[0].id}'`, `UPDATE gl_entries SET debit = 1 WHERE voucher_id = '${vl.data[0].id}'`]) {
    try { await env.DB.prepare(sql).run(); } catch { blocked++; }
  }
  check('匯入的資料一樣改不了、刪不掉', blocked === 3);

  const pl2 = await call('POST', `${IP}/plan`, impT, { accounts: accts, numbers: fin.vouchers.map((v) => v.number) });
  check('再匯入同一個檔案：會發現 25 張已存在', pl2.data.duplicates.length === 25 && pl2.data.counts.create === 0, pl2.data.counts);
  const b2 = await mkBatch(); await upload(b2.data.id, fin.vouchers);
  const c3 = await call('POST', `${IP}/${b2.data.id}/commit`, impT, {});
  check('重複的傳票會略過、也不會重複開帳', c3.status === 200 && c3.data.skipped_duplicates === 25 && c3.data.vouchers === 0 && !c3.data.opening_voucher && c3.data.verify.matched === 12, c3.data);

  check('只能復原最近一次的匯入', (await call('POST', `${IP}/${b1.data.id}/rollback`, impT, { reason: '測試' })).status === 409);
  check('復原要寫原因', (await call('POST', `${IP}/${b2.data.id}/rollback`, impT, {})).status === 400);
  check('復原最近一次', (await call('POST', `${IP}/${b2.data.id}/rollback`, impT, { reason: '測試' })).status === 200);
  const rb = await call('POST', `${IP}/${b1.data.id}/rollback`, impT, { reason: '匯錯檔案' });
  check('整批復原：刪掉 26 張匯入的傳票', rb.status === 200 && rb.data.deleted_vouchers === 26, rb.data);
  const tbAfter = await call('GET', `/api/orgs/${oid}/reports/trial-balance?from=2025-08-01&to=2026-07-31`, impT);
  check('復原後總分類帳是空的', tbAfter.data.totals.debit === 0 && tbAfter.data.rows.every((r) => !r.opening));
  check('復原過的不能再復原', (await call('POST', `${IP}/${b1.data.id}/rollback`, impT, { reason: 'x' })).status === 409);

  const b3 = await mkBatch(); await upload(b3.data.id, fin.vouchers, 2000);
  const c4 = await call('POST', `${IP}/${b3.data.id}/commit`, impT, {});
  check('復原後可以重新匯入', c4.status === 200 && c4.data.vouchers === 26 && c4.data.verify.matched === 12, c4.data);
  await call('POST', `/api/orgs/${oid}/members`, impT, { email: 'appr@mail.thvs.tp.edu.tw', role: 'approver' });
  const apprT = await token('appr@mail.thvs.tp.edu.tw');
  const rev = await call('POST', `/api/orgs/${oid}/vouchers/${(await call('GET', `/api/orgs/${oid}/vouchers?q=DHS11409100015`, impT)).data[0].id}/reverse`, apprT, { reason: '測試', voucher_date: '2026-08-05' });
  check('匯入的傳票也可以沖銷', rev.status === 200, rev.data);
  check('有傳票被沖銷後就不能整批復原', (await call('POST', `${IP}/${b3.data.id}/rollback`, impT, { reason: 'x' })).status === 409);
  const hist = await call('GET', IP, impT);
  check('匯入紀錄', hist.data.length === 3 && hist.data[0].can_rollback && hist.data.filter((h) => h.status === 'rolled_back').length === 2);
  const aud = await call('GET', `/api/orgs/${oid}/audit`, impT);
  check('匯入和復原都寫入稽核紀錄', aud.data.filter((a) => a.entity === 'import').length === 5);

  // 科目有問題的情況
  const bad = await call('POST', `${IP}/plan`, impT, { accounts: [{ code: '9101', name: '不明科目', has_lines: true }, { code: '1102201', name: 'x', has_lines: true }, { code: '110220101', name: '子', has_lines: true }] });
  check('找不到上層、或已記帳的科目底下要再開子科目，都會列出問題', bad.data.errors.length === 2 && bad.data.errors.some((e) => e.startsWith('9101')) && bad.data.errors.some((e) => e.startsWith('110220101')), bad.data.errors);
  check('子科目建立不了時，上層科目照樣可以記帳', !bad.data.post_errors.length && bad.data.items.find((x) => x.code === '1102201').postable, bad.data);
  const ao = await call('POST', IP, impT, { mode: 'accounts', accounts: [{ code: '1102301', name: '定期存款-範例銀行' }, { code: '9101', name: '不明科目' }, { code: '910101', name: '不明子科目' }] });
  check('只建立科目：有建立不了的科目也不擋下', ao.status === 201, ao.data);
  const aoc = await call('POST', `${IP}/${ao.data.id}/commit`, impT, {});
  check('只建立科目：建立可以建立的，其餘略過', aoc.status === 200 && aoc.data.accounts_created === 1 && aoc.data.accounts_failed === 2, aoc.data);
  const pl9 = await call('POST', `${IP}/plan`, impT, { accounts: [{ code: '9101', name: '不明科目' }, { code: '910101', name: '不明子科目' }] });
  check('上層建立不了，子科目也不會被放到別的地方', /上層科目 9101/.test(pl9.data.items.find((x) => x.code === '910101').error), pl9.data.items);
  check('別校的管理員不能匯入這所學校', (await call('POST', `${IP}/plan`, adminT, { accounts: accts })).status === 403);
}

console.log('部分匯入與問題報告');
{
  const buf = readFileSync(new URL('./fixtures/sample-old-gl.xlsx', import.meta.url));
  const full = parseLedger(await readXlsx(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)));
  // 模擬：匯出時漏了 21031 應付帳款（傳票的另一邊不在檔案裡、上期結餘也不平衡）
  const DROP = '21031';
  const parsed = { ...full, accounts: full.accounts.filter((a) => a.code !== DROP),
    vouchers: full.vouchers.map((v) => { const lines = v.lines.filter((l) => l.code !== DROP); return { ...v, lines, debit: lines.reduce((t, l) => t + l.debit, 0), credit: lines.reduce((t, l) => t + l.credit, 0) }; }) };
  parsed.opening = { debit: full.opening.debit, credit: full.opening.credit - 120000 };
  const fin = finalize(parsed);
  check('少了一個科目：有傳票不平衡、上期結餘不平衡', fin.unbalanced.length > 0 && !fin.openingBalanced, fin.unbalanced.length);

  const IMP = 'imp2@mail.thvs.tp.edu.tw';
  const impT = await token(IMP);
  const o = await call('POST', '/api/orgs', sa, { name: '部分匯入測試學校', allowed_domains: 'mail.thvs.tp.edu.tw', admin_email: IMP });
  const oid = o.data.org.id; const IP = `/api/orgs/${oid}/imports`;
  // 新系統先把 5202 停用 → 原系統的 52021 建立不了
  const A0 = Object.fromEntries((await call('GET', `/api/orgs/${oid}/accounts`, impT)).data.map((a) => [a.code, a]));
  const off = await call('PATCH', `/api/orgs/${oid}/accounts/${A0['5202'].id}`, impT, { is_active: false });
  check('（準備）停用 5202', off.status === 200, off.data);

  const accts = parsed.accounts.map((a) => ({ code: a.code, name: a.name, has_lines: a.line_count > 0 && !a.summary, summary: a.summary }));
  const pl = await call('POST', `${IP}/plan`, impT, { accounts: accts, numbers: fin.vouchers.map((v) => v.number) });
  check('科目對照：52021 建立不了，其他照常', pl.status === 200 && pl.data.errors.length === 1 && pl.data.errors[0].startsWith('52021') && pl.data.counts.failed === 1, pl.data.errors);
  const cls = classify(parsed, fin, pl.data, pl.data.duplicates);
  const unbalNums = new Set(fin.unbalanced.map((v) => v.number));
  const uses52021 = fin.vouchers.filter((v) => v.lines.some((l) => l.code === '52021'));
  check('不平衡和用到 52021 的傳票都不匯入，其他都可以匯入',
    cls.skipped.length === new Set([...unbalNums, ...uses52021.map((v) => v.number)]).size && cls.importable.length === fin.vouchers.length - cls.skipped.length && cls.importable.every((v) => v.debit === v.credit),
    [cls.skipped.length, cls.importable.length]);
  const cats = new Set(cls.issues.map((x) => x.category));
  check('問題報告：科目、傳票、期初開帳都有列出', ['科目建立不了', '傳票用到有問題的科目', '傳票借貸不平衡', '期初開帳傳票未建立'].every((c) => cats.has(c)), [...cats]);
  check('問題報告每一筆都有說明和處理建議', cls.issues.every((x) => x.detail && x.hint));
  check('未匯入的分錄都列在明細裡', cls.lines.length === cls.skipped.reduce((t, x) => t + x.voucher.lines.length, 0));

  const b = await call('POST', IP, impT, { mode: 'full', source_name: 'partial.xlsx', accounts: accts, period_from: parsed.period.from, period_to: parsed.period.to,
    openings: parsed.accounts.map((a) => ({ code: a.code, amount: a.opening })), expected: fin.expected, line_count: cls.importLines + 2,
    skipped_closing: fin.skipped, skipped_problem: cls.skipped.length, report: { issues: cls.issues, lines: cls.lines } });
  check('有問題也可以建立匯入批次', b.status === 201, b.data);
  const ups = [];
  let seq = 0;
  for (const v of cls.importable) {
    ups.push(await call('POST', `${IP}/${b.data.id}/lines`, impT, { start_seq: seq, vouchers: [{ number: v.number, date: v.date, voucher_type: v.voucher_type, description: v.description, lines: v.lines.map(({ code, debit, credit, memo }) => ({ code, debit, credit, memo })) }] }));
    seq += v.lines.length;
  }
  // 最後一道把關：預覽之後才出問題的傳票（記在統制科目 1101 上）
  ups.push(await call('POST', `${IP}/${b.data.id}/lines`, impT, { start_seq: seq, vouchers: [{ number: 'LATE-1', date: '2025-09-01', voucher_type: 'transfer', description: '記在統制科目', lines: [{ code: '1101', debit: 5 }, { code: '11011', credit: 5 }] }] }));
  check('上傳可以匯入的傳票', ups.every((r) => r.status === 200), ups.filter((r) => r.status !== 200).map((r) => r.data));
  const c = await call('POST', `${IP}/${b.data.id}/commit`, impT, {});
  check('部分匯入成功', c.status === 200, c.data);
  check('匯入可以匯入的傳票、略過有問題的', c.data.vouchers === cls.importable.length && c.data.skipped_problem === cls.skipped.length + 1, c.data);
  check('上期結餘不平衡：不建立期初開帳傳票，列入問題', !c.data.opening_voucher && c.data.opening_skipped && c.data.issues.some((x) => x.category === '期初開帳傳票未建立'), c.data.issues);
  check('最後把關略過的傳票也列入問題', c.data.issues.some((x) => x.number === 'LATE-1' && /1101/.test(x.detail)), c.data.issues);
  check('52021 沒有建立，其他科目照常建立', c.data.accounts_failed === 1 && c.data.accounts_created === pl.data.counts.create, c.data);
  const tb = await call('GET', `/api/orgs/${oid}/reports/trial-balance?from=2025-08-01&to=2026-07-31`, impT);
  check('部分匯入後試算表仍然平衡', tb.data.balanced, tb.data.totals);

  const hist = await call('GET', IP, impT);
  check('匯入紀錄看得到有問題報告', hist.data[0].issue_count > 0 && hist.data[0].result.skipped_problem === cls.skipped.length + 1 && !hist.data[0].result.issues, hist.data[0]);
  const rep = await call('GET', `${IP}/${b.data.id}/report`, impT);
  check('之後可以再取得問題報告（期初以實際結果為準，不重複）', rep.status === 200 && rep.data.issues.filter((x) => x.category === '期初開帳傳票未建立').length === 1 && rep.data.lines.length === cls.lines.length && rep.data.issues.some((x) => x.number === 'LATE-1'), rep.data.issues.map((x) => x.category));
  check('會計不能看匯入問題報告', (await call('GET', `${IP}/${b.data.id}/report`, accT)).status === 403);

  const xbytes = writeXlsx(reportSheets(rep.data, { school: '部分匯入測試學校', source: 'partial.xlsx', period: parsed.period, status: '已匯入' }));
  const sheets = await readXlsx(xbytes.buffer.slice(xbytes.byteOffset, xbytes.byteOffset + xbytes.byteLength));
  const list = sheets.find((x) => x.name === '問題清單');
  check('問題報告匯出成 Excel：三個工作表', sheets.map((x) => x.name).join() === '摘要,問題清單,未匯入分錄明細', sheets.map((x) => x.name));
  check('Excel 的問題清單有備註（處理建議）欄，筆數正確', list.rows[0].at(-1) === '備註（處理建議）' && list.rows.length === rep.data.issues.length + 1, list.rows[0]);
  check('Excel 金額是數字、可以加總', list.rows.slice(1).some((r) => typeof r[7] === 'number' && r[7] > 0));
  const det = sheets.find((x) => x.name === '未匯入分錄明細');
  check('Excel 的未匯入分錄明細', det.rows.length === cls.lines.length + 1);

  // 修正問題（啟用 5202）後，重新匯入同一個檔案：已匯入的略過，只補之前不能匯入的部分
  await call('PATCH', `/api/orgs/${oid}/accounts/${A0['5202'].id}`, impT, { is_active: true });
  const pl2 = await call('POST', `${IP}/plan`, impT, { accounts: accts, numbers: fin.vouchers.map((v) => v.number) });
  const cls2 = classify(parsed, fin, pl2.data, pl2.data.duplicates);
  check('修正後重新匯入：已匯入的不再列入、52021 可以建立', !pl2.data.errors.length && cls2.importable.length === uses52021.filter((v) => !unbalNums.has(v.number)).length, [pl2.data.errors, cls2.importable.length]);
}

console.log('新系統還沒有科目表（建學校時沒有套用範本）');
{
  const buf = readFileSync(new URL('./fixtures/sample-old-gl.xlsx', import.meta.url));
  const parsed = parseLedger(await readXlsx(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)));
  const fin = finalize(parsed);
  const IMP = 'imp@mail.thvs.tp.edu.tw';
  const impT = await token(IMP);
  const o = await call('POST', '/api/orgs', sa, { name: '空白科目表學校', allowed_domains: 'mail.thvs.tp.edu.tw', admin_email: IMP, seed_template: false });
  const oid = o.data.org.id; const IP = `/api/orgs/${oid}/imports`;
  check('建學校時沒有套用範本，科目表是空的', o.data.seeded_accounts === 0 && (await call('GET', `/api/orgs/${oid}/accounts`, impT)).data.length === 0);
  const accts = parsed.accounts.map((a) => ({ code: a.code, name: a.name, has_lines: a.line_count > 0 && !a.summary, summary: a.summary }));
  const pl = await call('POST', `${IP}/plan`, impT, { accounts: accts, numbers: fin.vouchers.map((v) => v.number) });
  check('沒有上層科目時，依預設科目表自動補建上層，所有科目都可以建立', pl.status === 200 && !pl.data.errors.length && !pl.data.post_errors.length && pl.data.counts.create === accts.length, [pl.data.errors, pl.data.counts]);
  check('自動補建的上層包含最上層和中間層', ['1', '11', '1101', '1102', '2', '5', '5202'].every((c) => pl.data.auto_parents.some((x) => x.code === c)) && pl.data.counts.auto_parents === pl.data.auto_parents.length, pl.data.auto_parents);
  check('原系統科目放在補建的上層底下', pl.data.items.find((x) => x.code === '1102101').parent_code === '1102' && pl.data.items.find((x) => x.code === '52021').parent_code === '5202');
  check('預設範本沒有的類別（9 開頭）仍然列為建立不了', (await call('POST', `${IP}/plan`, impT, { accounts: [{ code: '9101', name: '不明' }] })).data.errors.length === 1);

  // 只建立科目
  const ao = await call('POST', IP, impT, { mode: 'accounts', source_name: 'sample.xlsx', accounts: accts });
  const aoc = await call('POST', `${IP}/${ao.data.id}/commit`, impT, {});
  check('只建立科目：原系統科目和補建的上層都建立了', aoc.status === 200 && aoc.data.accounts_created === accts.length + pl.data.auto_parents.length && !aoc.data.accounts_failed, aoc.data);
  const AC = Object.fromEntries((await call('GET', `/api/orgs/${oid}/accounts`, impT)).data.map((a) => [a.code, a]));
  check('補建的上層是統制科目、層級正確', AC['1'].is_postable === 0 && AC['1'].level === 1 && AC['11'].level === 2 && AC['1102'].is_postable === 0 && AC['1102101'].is_postable === 1 && AC['1102101'].parent_id === AC['1102'].id, [AC['1'], AC['1102']]);

  // 接著匯入傳票
  const b = await call('POST', IP, impT, { mode: 'full', source_name: 'sample.xlsx', accounts: accts, period_from: parsed.period.from, period_to: parsed.period.to,
    openings: parsed.accounts.map((a) => ({ code: a.code, amount: a.opening })), expected: fin.expected, line_count: fin.lineCount, skipped_closing: fin.skipped });
  let seq = 0;
  for (const v of fin.vouchers) { await call('POST', `${IP}/${b.data.id}/lines`, impT, { start_seq: seq, vouchers: [{ number: v.number, date: v.date, voucher_type: v.voucher_type, description: v.description, lines: v.lines }] }); seq += v.lines.length; }
  const c = await call('POST', `${IP}/${b.data.id}/commit`, impT, {});
  check('空白科目表的學校也能完整匯入，餘額全部一致', c.status === 200 && c.data.vouchers === fin.vouchers.length + 1 && !c.data.skipped_problem && c.data.verify.matched === c.data.verify.checked && c.data.verify.checked > 0, c.data);
}

console.log('用 Excel 匯入會計科目');
{
  const ab = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  const IMP = 'coa@mail.thvs.tp.edu.tw';
  const impT = await token(IMP);
  const o = await call('POST', '/api/orgs', sa, { name: '科目匯入測試學校', allowed_domains: 'mail.thvs.tp.edu.tw', admin_email: IMP });
  const oid = o.data.org.id; const CP = `/api/orgs/${oid}/imports/coa`;
  let A = Object.fromEntries((await call('GET', `/api/orgs/${oid}/accounts`, impT)).data.map((a) => [a.code, a]));

  // 範本
  const tpl = writeXlsx(templateSheets(Object.values(A), { school: '科目匯入測試學校' }));
  const tsheets = await readXlsx(ab(tpl));
  check('範本有三個工作表：匯入科目、填寫說明、目前的科目表', tsheets.map((x) => x.name).join() === '匯入科目,填寫說明,目前的科目表（參考）', tsheets.map((x) => x.name));
  check('範本的欄位名稱正確', tsheets[0].rows[0].join() === TEMPLATE_COLUMNS.map((c) => c.header).join(), tsheets[0].rows[0]);
  check('範本附上目前的科目表可以對照', tsheets[2].rows.length === Object.keys(A).length + 1);
  const tplXml = new TextDecoder().decode(tpl);
  check('範本的「明細科目」「正常餘額」有下拉選單、代碼欄是文字格式', /<dataValidation type="list"[^>]*sqref="D2:D3001"><formula1>"是,否"/.test(tplXml) && /<col min="1" max="1" width="18" customWidth="1" style="5"\/>/.test(tplXml));
  const emptyParse = parseCoaSheets(tsheets);
  check('空白範本：說明沒有要匯入的科目（參考用的科目表不會被匯入）', !emptyParse.rows.length && /匯入科目/.test(emptyParse.problems[0]), emptyParse);

  // 準備：停用 1108 存貨；1104 應收票據已經有傳票使用
  await call('PATCH', `/api/orgs/${oid}/accounts/${A['1108'].id}`, impT, { is_active: false });
  const uid = (await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(IMP).first()).id;
  await env.DB.prepare("INSERT INTO vouchers (id, org_id, voucher_type, voucher_date, fiscal_year, description, created_by) VALUES ('coa-v1', ?, 'transfer', '2025-09-01', 114, '草稿', ?)").bind(oid, uid).run();
  await env.DB.prepare("INSERT INTO voucher_lines (id, voucher_id, org_id, line_no, account_id, debit) VALUES ('coa-l1', 'coa-v1', ?, 1, ?, 100)").bind(oid, A['1104'].id).run();

  const data = [
    ['1102101', '銀行存款－臺灣銀行', '', '', '', '活期存款'],             // 2 自動找上層 1102
    [1102102, '銀行存款－土地銀行', 1102, '是', '借', ''],                  // 3 代碼是數字
    ['1101', '現金', '', '', '', ''],                                      // 4 已存在（同名）
    ['1102', '銀行存款（新名稱）', '', '', '', ''],                         // 5 已存在（不同名）
    ['110210101', '臺灣銀行－薪資帳戶', '', '', '', ''],                    // 6 上層是同一檔案裡的 1102101
    ['1102101', '重複的列', '', '', '', ''],                               // 7 檔案裡重複
    ['11O3', '代碼打錯', '', '', '', ''],                                  // 8 代碼格式錯誤
    ['5999', '', '', '', '', ''],                                          // 9 沒有名稱
    ['599901', '雜項－測試', '', '', '', ''],                              // 10 上層 5999 建立不了
    ['4199', '上層填錯', '5', '', '', ''],                                 // 11 上層代碼不是開頭
    ['9101', '不明類別', '', '', '', ''],                                  // 12 9 開頭
    ['110501', '明細欄亂填', '', '可能', '', ''],                           // 13 明細欄格式錯誤
    ['2199', '其他負債－測試', '', '否', '', ''],                           // 14 統制科目
    ['219901', '其他負債－子科目', '', '', '', ''],                         // 15
    ['110801', '存貨－文具', '', '', '', ''],                              // 16 上層已停用
    ['110401', '應收票據－甲', '', '', '', ''],                            // 17 上層已有傳票
    ['110301', '短期投資－定存', '', '', '貸', ''],                         // 18 上層 1103 改統制、正常餘額貸
    [1.2e21, '代碼被科學記號', '', '', '', ''],                             // 19
    ['', '', '', '', '', ''],                                              // 20 空白列略過
    ['11021019', '台灣企銀', '1102101', '', '', ''],                         // 21 明確指定上層（同檔案）
  ];
  const filled = writeXlsx([{ name: '匯入科目', columns: TEMPLATE_COLUMNS.map(({ header }) => ({ header })), rows: data }, templateSheets(Object.values(A))[2]]);
  const parsed = parseCoaSheets(await readXlsx(ab(filled)));
  check('讀取填好的範本：空白列略過、列號正確、數字代碼轉成文字', parsed.sheet === '匯入科目' && parsed.rows.length === data.length - 1 && parsed.rows[1].code === '1102102' && parsed.rows[1].parent_code === '1102' && parsed.rows.at(-1).row === 21, parsed.rows.slice(0, 2));

  check('會計不能匯入科目', (await call('POST', `${CP}/plan`, accT, { rows: parsed.rows })).status === 403);
  const pl = await call('POST', `${CP}/plan`, impT, { rows: parsed.rows });
  const byRow = Object.fromEntries(pl.data.rows.map((r) => [r.row, r]));
  const cat = (row) => pl.data.issues.find((x) => x.row === row)?.category;
  check('預覽：可以建立的、已存在的、有問題的分開計算', pl.status === 200 && pl.data.counts.create === 7 && pl.data.counts.exists === 2 && pl.data.counts.failed === 10 && pl.data.counts.total === 19, pl.data.counts);
  check('已經有的科目略過，並列入報告', byRow[4].status === 'exists' && byRow[5].status === 'exists' && cat(4) === '科目已存在' && /銀行存款/.test(pl.data.issues.find((x) => x.row === 5).detail), [byRow[4], byRow[5]]);
  check('上層空白時自動找代碼開頭最長的科目', byRow[2].parent_code === '1102' && byRow[6].parent_code === '1102101' && byRow[21].parent_code === '1102101');
  check('有子科目的科目建立成統制科目', byRow[2].postable === 0 && byRow[6].postable === 1 && byRow[14].postable === 0);
  check('各種問題都列出正確的類別',
    cat(7) === '檔案裡重複' && cat(8) === '科目代碼格式錯誤' && cat(9) === '資料不完整' && cat(10) === '上層科目建立不了' && cat(11) === '上層科目不正確'
    && cat(12) === '找不到上層科目' && cat(13) === '資料格式錯誤' && cat(16) === '上層科目已停用' && cat(17) === '上層科目已有傳票' && cat(19) === '科目代碼格式錯誤',
    pl.data.issues.map((x) => [x.row, x.category]));
  check('科學記號的代碼有說明原因', /科學記號/.test(pl.data.issues.find((x) => x.row === 19).detail));
  check('每一筆問題都有說明和處理建議', pl.data.issues.every((x) => x.detail && x.hint));
  check('既有明細科目 1102、1103 會改成統制科目（列為請留意）', ['1102', '1103'].every((c) => pl.data.to_control.some((x) => x.code === c)) && pl.data.issues.some((x) => x.level === 'warn' && x.code === '1103'));

  const cm = await call('POST', `${CP}/commit`, impT, { rows: parsed.rows, source_name: '科目.xlsx' });
  check('匯入：只建立可以建立的科目', cm.status === 201 && cm.data.to_control === 2 && cm.data.auto_parents === 0 && cm.data.accounts_created === 7 && cm.data.skipped_exists === 2 && cm.data.accounts_failed === 10, cm.data);
  A = Object.fromEntries((await call('GET', `/api/orgs/${oid}/accounts`, impT)).data.map((a) => [a.code, a]));
  check('科目放在正確的上層底下，層級正確', A['1102101'].parent_id === A['1102'].id && A['110210101'].parent_id === A['1102101'].id && A['110210101'].level === A['1102'].level + 2 && A['219901'].parent_id === A['2199'].id);
  check('明細／統制、正常餘額、說明都照檔案', A['1102101'].is_postable === 0 && A['110210101'].is_postable === 1 && A['2199'].is_postable === 0 && A['110301'].normal_balance === 'credit' && A['1102102'].normal_balance === 'debit' && A['1102101'].description === '活期存款');
  check('已存在的科目沒有被修改，有問題的沒有建立', A['1102'].name === '銀行存款' && !A['599901'] && !A['9101'] && !A['110801'] && !A['110401'] && A['1103'].is_postable === 0 && A['1104'].is_postable === 1);
  const aud = (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND entity = 'account' AND action = 'create'").bind(oid).first()).n;
  check('每個新科目都有稽核紀錄', aud === 7, aud);

  const hist = await call('GET', `/api/orgs/${oid}/imports`, impT);
  check('匯入紀錄看得到這次科目匯入和報告', hist.data[0].source_kind === 'coa' && hist.data[0].mode === 'accounts' && hist.data[0].issue_count === pl.data.issues.length && !hist.data[0].can_rollback, hist.data[0]);
  const rep = await call('GET', `/api/orgs/${oid}/imports/${cm.data.id}/report`, impT);
  check('之後可以再取得報告（含逐列結果）', rep.status === 200 && rep.data.source_kind === 'coa' && rep.data.issues.length === pl.data.issues.length && rep.data.rows.length === 19, rep.data);
  const xb = writeXlsx(coaReportSheets(rep.data, { school: '科目匯入測試學校', source: '科目.xlsx', status: '已匯入' }));
  const xs = await readXlsx(ab(xb));
  const list = xs.find((x) => x.name === '問題清單');
  check('報告匯出成 Excel：摘要、問題清單、逐列結果', xs.map((x) => x.name).join() === '摘要,問題清單,逐列結果', xs.map((x) => x.name));
  check('Excel 問題清單有 Excel 列號和備註（處理建議）', list.rows[0][3] === 'Excel 列號' && list.rows[0].at(-1) === '備註（處理建議）' && list.rows.length === rep.data.issues.length + 1 && list.rows.some((r) => r[2] === '科目已存在' && r[1] === '略過（已有這個科目）'), list.rows[0]);
  check('Excel 逐列結果每一列都有處理結果', xs[2].rows.length === 20 && xs[2].rows.slice(1).every((r) => r[3]), xs[2].rows.slice(0, 3));

  // 修正後重新匯入同一個檔案：已建立的略過，不會重複
  const pl2 = await call('POST', `${CP}/plan`, impT, { rows: parsed.rows });
  check('重新匯入同一個檔案：剛建立的都變成「已存在」', pl2.data.counts.create === 0 && pl2.data.counts.exists === 9, pl2.data.counts);
  const cm2 = await call('POST', `${CP}/commit`, impT, { rows: parsed.rows, source_name: '科目.xlsx' });
  check('沒有可以新增的科目時不建立匯入紀錄', cm2.status === 400 && (await call('GET', `/api/orgs/${oid}/imports`, impT)).data.length === 1, cm2.data);
  check('格式錯誤的請求被擋', (await call('POST', `${CP}/plan`, impT, { rows: [] })).status === 400);

  // 空白科目表：只填明細科目，上層依預設科目表自動補建；也可以自己填最上層
  const E = 'coa2@mail.thvs.tp.edu.tw';
  const eT = await token(E);
  const eo = await call('POST', '/api/orgs', sa, { name: '空白科目表學校二', allowed_domains: 'mail.thvs.tp.edu.tw', admin_email: E, seed_template: false });
  const EP = `/api/orgs/${eo.data.org.id}/imports/coa`;
  const er = [{ row: 2, code: '1', name: '資產類' }, { row: 3, code: '1102101', name: '臺灣銀行' }, { row: 4, code: '9', name: '不明' }, { row: 5, code: '410101', name: '學費收入－日間部' }];
  const ep = await call('POST', `${EP}/plan`, eT, { rows: er });
  check('空白科目表：最上層 1 用檔案的名稱，其他上層依預設科目表補建', ep.data.counts.create === 3 && !ep.data.auto_parents.some((x) => x.code === '1') && ['11', '1102', '4', '41', '4101'].every((c) => ep.data.auto_parents.some((x) => x.code === c)), ep.data.auto_parents);
  check('最上層只能是 1～5', ep.data.issues.some((x) => x.row === 4 && x.category === '找不到上層科目'));
  const ec = await call('POST', `${EP}/commit`, eT, { rows: er, source_name: 'x.xlsx' });
  const EA = Object.fromEntries((await call('GET', `/api/orgs/${eo.data.org.id}/accounts`, eT)).data.map((a) => [a.code, a]));
  check('空白科目表：科目和補建的上層都建立了', ec.status === 201 && ec.data.auto_parents === 5 && ec.data.accounts_from_file === 3 && EA['1'].name === '資產類' && EA['1'].level === 1 && EA['1102101'].parent_id === EA['1102'].id && EA['410101'].category === 'revenue' && EA['410101'].normal_balance === 'credit', ec.data);
}

// ---------- 客戶供應商對照表、傳票新欄位 ----------
{
  console.log('客戶供應商對照表');
  const ab = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  const P = `/api/orgs/${org}/parties`;
  check('檢視者可以看客戶供應商', (await call('GET', P, viewT)).status === 200);
  check('檢視者不能新增客戶供應商', (await call('POST', P, viewT, { code: 'X1', short_name: 'x' })).status === 403);
  check('出納不能新增客戶供應商', (await call('POST', P, cashT, { code: 'X1', short_name: 'x' })).status === 403);
  const v1 = await call('POST', P, accT, { code: '22638308', short_name: '才興國際', full_name: '才興國際企業股份有限公司', kind: 'vendor', tax_id: '22638308', contact_zip: '104', contact_addr: '台北市中山區新生北路3段46號1樓', lng: '121.52', lat: '25.06' });
  check('會計新增客戶供應商', v1.status === 201 && v1.data.kind === 'vendor' && v1.data.lng === 121.52 && !v1.data.warnings.length, v1.data);
  check('代號重複 → 409', (await call('POST', P, accT, { code: '22638308', short_name: '重複' })).status === 409);
  check('統一編號不是 8 位數被擋', (await call('POST', P, accT, { code: 'B2', short_name: 'x', tax_id: '1234' })).status === 400);
  check('代號有空白以外的怪字元被擋', (await call('POST', P, accT, { code: '中文代號', short_name: 'x' })).status === 400);
  const v2 = await call('POST', P, accT, { code: 'B3', short_name: '檢查碼錯', tax_id: '12345678' });
  check('統一編號檢查碼錯誤只提醒、不擋', v2.status === 201 && v2.data.warnings.length === 1, v2.data);
  check('請款客戶要是已存在的代號', (await call('POST', P, accT, { code: 'B4', short_name: 'x', bill_to: 'NOPE' })).status === 400);
  check('不能改代號', (await call('PATCH', `${P}/${v1.data.id}`, accT, { code: 'ZZ' })).status === 400);
  check('B 校看不到 A 校客戶供應商', (await call('GET', `/api/orgs/${other}/parties`, adminT)).status === 403);

  console.log('傳票：序號、客供商、專案、指定號碼、附件');
  const vend = v1.data;
  const pay = { voucher_type: 'payment', voucher_date: '2026-09-10', description: '付才興國際設備款', attachments: 2, number: 'P-0001',
    lines: [{ account_id: C['2103'].id, debit: 3000, party_id: vend.id, project_code: 'MOE115' }, { account_id: C['1101'].id, credit: 3000 }] };
  const d1 = await call('POST', V, cashT, pay);
  check('傳票可以記客供商、專案、附件張數、指定號碼', d1.status === 201 && d1.data.number === 'P-0001' && d1.data.attachments === 2
    && d1.data.lines[0].party_code === '22638308' && d1.data.lines[0].project_code === 'MOE115' && !d1.data.warnings.some((w) => w.includes('往來科目')), d1.data);
  check('指定號碼不能重複', (await call('POST', V, cashT, pay)).status === 409);
  check('不能用自動編號的格式', (await call('POST', V, cashT, { ...pay, number: '115-支-00001' })).status === 400);
  const noParty = await call('POST', V, cashT, { ...pay, number: '', lines: [{ account_id: C['2103'].id, debit: 100 }, { account_id: C['1101'].id, credit: 100 }] });
  check('往來科目沒填客供商會提醒（不擋）', noParty.status === 201 && noParty.data.number === null && noParty.data.warnings.some((w) => w.includes('第 1 行')), noParty.data.warnings);
  const otherParty = (await call('POST', `/api/orgs/${other}/parties`, sa, { code: 'O1', short_name: '別校廠商' })).data;
  check('B 校的客供商不能用在 A 校傳票', (await call('POST', V, cashT, { ...pay, number: '', lines: [{ ...pay.lines[0], party_id: otherParty.id }, pay.lines[1]] })).status === 400);
  check('處理中的傳票用到時不能停用客供商', (await call('PATCH', `${P}/${vend.id}`, accT, { is_active: false })).status === 400);
  const seqBefore = (await env.DB.prepare('SELECT COALESCE(SUM(last_no),0) n FROM voucher_sequences WHERE org_id = ?').bind(org).first()).n;
  await call('POST', `${V}/${d1.data.id}/submit`, cashT, {});
  const posted = await call('POST', `${V}/${d1.data.id}/post`, apprT, {});
  const seqAfter = (await env.DB.prepare('SELECT COALESCE(SUM(last_no),0) n FROM voucher_sequences WHERE org_id = ?').bind(org).first()).n;
  check('核准時用指定號碼，不佔用自動編號', posted.status === 200 && posted.data.number === 'P-0001' && seqAfter === seqBefore, [posted.data.number, seqBefore, seqAfter]);
  await call('POST', `${V}/${noParty.data.id}/submit`, cashT, {});
  const auto = await call('POST', `${V}/${noParty.data.id}/post`, apprT, {});
  check('沒指定號碼的照常自動編號', /^115-支-\d{5}$/.test(auto.data.number), auto.data.number);
  blocked = false;
  try { await env.DB.prepare('UPDATE vouchers SET attachments = 9 WHERE id = ?').bind(d1.data.id).run(); } catch { blocked = true; }
  check('已過帳傳票的附件張數也改不了', blocked);
  const led = await call('GET', `/api/orgs/${org}/reports/ledger?account_id=${C['2103'].id}&from=2026-08-01&to=2027-07-31`, viewT);
  check('總分類帳顯示客供商和專案', led.data.entries.some((e) => e.party_code === '22638308' && e.project_code === 'MOE115'), led.data.entries);
  check('專案代號清單', (await call('GET', `/api/orgs/${org}/projects`, viewT)).data.some((p) => p.code === 'MOE115'));
  const rev = await call('POST', `${V}/${d1.data.id}/reverse`, apprT, { reason: '測試', voucher_date: '2026-09-11' });
  check('沖銷傳票保留客供商和專案', rev.status === 200 && rev.data.reversal.lines[0].party_code === '22638308' && rev.data.reversal.lines[0].credit === 3000, rev.data);

  console.log('匯入客戶供應商');
  // 仿原系統列印版面：每頁重複校名、報表名稱、欄名，欄位有空欄
  const H = ['客供商代號', '公司名稱', null, null, null, '統一編號', '聯絡人', '電話', '行動電話', null, '傳真', '聯絡地址', null, null, null, '等級', '銷售折數'];
  const page = (n) => [['大華學校財團法人大華高中'], [null, null, null, null, null, null, null, '客戶供商對照表'], [null, null, null, null, null, null, null, null, null, null, null, null, null, '頁    次:', null, `${n} / 2`], H];
  const rowsX = [
    ...page(1).slice(1),
    ['00549186', '益佳商行', null, null, null, '00549186', null, null, null, null, null, '臺北市北投區中央南路1段154號1樓', null, null, null, null, 100],
    ['22638308', '才興國際企業股份有限公司', null, null, null, '22638308', '陳先生', '02-25917000', '0939705635', null, '02-25930519', '台北市', null, null, null, null, 100],
    ['114-1', null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, 100],
    ['A1001', '王小明', null, null, null, '1234', null, null, null, null, null, null, null, null, null, null, 100],
    ...page(2),
    ['00549186', '益佳商行（重複）', null, null, null, null, null, null, null, null, null, null, null, null, null, null, 100],
    ['ae61037', '臺淑玲', null, null, null, null, null, null, null, null, null, '新北市淡水區', null, null, null, null, 100],
  ];
  const xb = writeXlsx([{ name: 'Report', preface: ['大華學校財團法人大華高中'], rows: rowsX }]);
  const parsedP = parsePartySheets(await readXlsx(ab(xb)));
  check('讀得懂原系統列印版面，每頁表頭略過', parsedP.rows.length === 6 && parsedP.rows[0].code === '00549186' && parsedP.rows[0].full_name === '益佳商行' && parsedP.rows[0].contact_addr.startsWith('臺北市'), parsedP);
  const IP = `${P}/import`;
  check('檢視者不能匯入', (await call('POST', `${IP}/plan`, viewT, { rows: parsedP.rows })).status === 403);
  const plan = await call('POST', `${IP}/plan`, accT, { rows: parsedP.rows, default_kind: 'vendor' });
  const pc = plan.data.counts;
  check('預覽：新增 3、已存在 1、檔案重複 1、沒名稱 1', pc.create === 3 && pc.exists === 1 && pc.dup === 1 && pc.failed === 1, pc);
  check('報告：沒有名稱的列、統編格式錯', plan.data.issues.some((x) => x.code === '114-1' && x.category === '資料不完整')
    && plan.data.issues.some((x) => x.code === 'A1001' && x.category === '欄位格式錯誤' && x.level === 'warn'), plan.data.issues);
  const cm = await call('POST', `${IP}/commit`, accT, { rows: parsedP.rows, default_kind: 'vendor', source_name: '客戶供應商對照表.xlsx' });
  const list = (await call('GET', P, accT)).data;
  const A1 = list.find((p) => p.code === 'A1001');
  check('匯入：建立 3 筆、原有資料沒被改', cm.status === 201 && cm.data.created === 3 && list.find((p) => p.code === '22638308').short_name === '才興國際'
    && A1 && A1.tax_id === null && A1.kind === 'vendor' && list.find((p) => p.code === '00549186').full_name === '益佳商行', cm.data);
  const hist = await call('GET', `${P}/imports`, accT);
  const rep = await call('GET', `${P}/imports/${hist.data[0].id}/report`, accT);
  check('匯入紀錄可以再取得報告', hist.data.length === 1 && rep.data.rows.length === 6 && rep.data.issues.length === plan.data.issues.length, rep.data);
  const xs = await readXlsx(ab(writeXlsx(partyReportSheets(rep.data, { source: 'x.xlsx' }))));
  check('匯入錯誤報告 Excel：摘要、問題清單、逐列結果', xs.map((x) => x.name).join() === '摘要,問題清單,逐列結果' && xs[1].rows.some((r) => r[4] === '114-1'), xs.map((x) => x.name));
  const again = await call('POST', `${IP}/commit`, accT, { rows: parsedP.rows, source_name: 'x.xlsx' });
  check('同一個檔案再匯入：全部略過，不會重複', again.status === 400 && (await call('GET', P, accT)).data.length === list.length, again.data);
  // 範本可以讀回來
  const tpl = await readXlsx(ab(writeXlsx(partyTemplateSheets(list))));
  const back = parsePartySheets(tpl);
  check('匯出的 Excel 可以原樣讀回', back.rows.length === list.length && back.rows.find((r) => r.code === '22638308').lng === '121.52' && back.rows.find((r) => r.code === '22638308').kind === '供應商', back.rows[0]);
  blocked = false;
  try { await env.DB.prepare('DELETE FROM parties WHERE id = ?').bind(vend.id).run(); } catch { blocked = true; }
  check('資料庫層禁止刪除客戶供應商', blocked);
}

await dispose();
console.log(`\n通過 ${pass} 項，失敗 ${fail} 項`);
process.exit(fail ? 1 : 0);
