// 資料庫結構（自動建立與升級）
// 系統每次啟動時會檢查資料表版本，缺少的部分自動補上，所以部署時不用手動建立資料表。
// 已經套用過的版本記錄在 _app_migrations；新的版本請加在陣列最後面，不要修改已發布的版本。

export const MIGRATIONS = [
  {
    name: '0001_init',
    sql: String.raw`
-- 第一階段：多校架構、帳號權限、會計科目表
-- 所有業務資料都帶 org_id（學校），權限檢查一律以 org_id 隔開。

PRAGMA foreign_keys = ON;

-- 學校（組織）
CREATE TABLE orgs (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  short_name      TEXT,
  allowed_domains TEXT NOT NULL,          -- 以逗號分隔，例如 mail.thvs.tp.edu.tw
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 8 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  is_active       INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_by      TEXT
);

-- 使用者（以 email 為主鍵概念；firebase_uid 首次登入時綁定）
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT,
  firebase_uid  TEXT UNIQUE,
  is_super_admin INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_login_at TEXT
);

-- 使用者在某所學校的角色（核准名單）
-- admin=系統管理員 accountant=會計 cashier=出納 approver=主管(核章) viewer=檢視
CREATE TABLE memberships (
  org_id     TEXT NOT NULL REFERENCES orgs(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL CHECK (role IN ('admin','accountant','cashier','approver','viewer')),
  is_active  INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_by TEXT,
  PRIMARY KEY (org_id, user_id)
);

-- 會計科目
CREATE TABLE accounts (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL REFERENCES orgs(id),
  code           TEXT NOT NULL,
  name           TEXT NOT NULL,
  category       TEXT NOT NULL CHECK (category IN ('asset','liability','equity','revenue','expense')),
  normal_balance TEXT NOT NULL CHECK (normal_balance IN ('debit','credit')),
  parent_id      TEXT REFERENCES accounts(id),
  level          INTEGER NOT NULL,
  is_postable    INTEGER NOT NULL DEFAULT 0,  -- 1=明細科目，可記帳；0=統制科目
  is_active      INTEGER NOT NULL DEFAULT 1,
  is_system      INTEGER NOT NULL DEFAULT 0,  -- 1=來自一致規定範本
  description    TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (org_id, code)
);
CREATE INDEX idx_accounts_org_parent ON accounts(org_id, parent_id);

-- 稽核紀錄：只能新增，不能修改或刪除
CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id      TEXT,
  actor_id    TEXT,
  actor_email TEXT,
  action      TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_id   TEXT,
  before_json TEXT,
  after_json  TEXT,
  ip          TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_audit_org_time ON audit_log(org_id, created_at);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

-- 科目不得刪除，只能停用（第二階段開始有分錄後，歷史必須保留）
CREATE TRIGGER accounts_no_delete BEFORE DELETE ON accounts
BEGIN SELECT RAISE(ABORT, 'accounts cannot be deleted; deactivate instead'); END;
`,
  },
  {
    name: '0002_vouchers',
    sql: String.raw`
-- 第二階段：傳票、過帳、沖銷
-- 流程：草稿 draft → 送審 submitted → 核准過帳 posted（可被沖銷 → reversed）
--       送審可退回成草稿；草稿可作廢 void。任何傳票都不能刪除。
-- 金額一律以「元」為單位的整數儲存，避免小數誤差。

PRAGMA foreign_keys = ON;

-- 是否要求「製票人與核准人不同人」（內部控制，預設開啟）
ALTER TABLE orgs ADD COLUMN require_separate_approver INTEGER NOT NULL DEFAULT 1;

-- 傳票（表頭）
CREATE TABLE vouchers (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL REFERENCES orgs(id),
  voucher_type    TEXT NOT NULL CHECK (voucher_type IN ('receipt','payment','transfer')), -- 收入／支出／轉帳傳票
  voucher_date    TEXT NOT NULL,                 -- YYYY-MM-DD
  fiscal_year     INTEGER NOT NULL,              -- 民國學年度（依學校會計年度起始月）
  number          TEXT,                          -- 過帳時才編號，例如 115-收-00001
  description     TEXT NOT NULL,
  counterparty    TEXT,                          -- 收付款對象
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','posted','reversed','void')),
  total           INTEGER NOT NULL DEFAULT 0,    -- 借方合計 = 貸方合計
  reversal_of_id  TEXT REFERENCES vouchers(id),  -- 這張是沖銷哪一張
  reversed_by_id  TEXT REFERENCES vouchers(id),  -- 這張被哪一張沖銷
  reject_reason   TEXT,
  created_by      TEXT NOT NULL REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  submitted_by    TEXT REFERENCES users(id),
  submitted_at    TEXT,
  posted_by       TEXT REFERENCES users(id),
  posted_at       TEXT,
  UNIQUE (org_id, number)
);
CREATE INDEX idx_vouchers_org_date ON vouchers(org_id, voucher_date);
CREATE INDEX idx_vouchers_org_status ON vouchers(org_id, status);

-- 傳票分錄（明細）
CREATE TABLE voucher_lines (
  id          TEXT PRIMARY KEY,
  voucher_id  TEXT NOT NULL REFERENCES vouchers(id),
  org_id      TEXT NOT NULL REFERENCES orgs(id),
  line_no     INTEGER NOT NULL,
  account_id  TEXT NOT NULL REFERENCES accounts(id),
  debit       INTEGER NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit      INTEGER NOT NULL DEFAULT 0 CHECK (credit >= 0),
  memo        TEXT,
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)),
  UNIQUE (voucher_id, line_no)
);
CREATE INDEX idx_lines_voucher ON voucher_lines(voucher_id);
CREATE INDEX idx_lines_account ON voucher_lines(account_id);

-- 總分類帳分錄：過帳時產生，只能新增（第三階段的報表都從這裡算）
CREATE TABLE gl_entries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id          TEXT NOT NULL REFERENCES orgs(id),
  voucher_id      TEXT NOT NULL REFERENCES vouchers(id),
  voucher_line_id TEXT NOT NULL UNIQUE REFERENCES voucher_lines(id), -- 同一行不可能過帳兩次
  account_id      TEXT NOT NULL REFERENCES accounts(id),
  entry_date      TEXT NOT NULL,
  fiscal_year     INTEGER NOT NULL,
  debit           INTEGER NOT NULL DEFAULT 0,
  credit          INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_gl_org_account_date ON gl_entries(org_id, account_id, entry_date);
CREATE INDEX idx_gl_org_date ON gl_entries(org_id, entry_date);

-- 傳票編號計數器（每校、每學年度、每種傳票各自連號）
CREATE TABLE voucher_sequences (
  org_id       TEXT NOT NULL REFERENCES orgs(id),
  fiscal_year  INTEGER NOT NULL,
  voucher_type TEXT NOT NULL,
  last_no      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, fiscal_year, voucher_type)
);

-- ===== 資料庫層的保護：就算程式有錯，也改不了已入帳的資料 =====

CREATE TRIGGER gl_no_update BEFORE UPDATE ON gl_entries
BEGIN SELECT RAISE(ABORT, 'gl_entries is append-only'); END;
CREATE TRIGGER gl_no_delete BEFORE DELETE ON gl_entries
BEGIN SELECT RAISE(ABORT, 'gl_entries is append-only'); END;

-- 只有已過帳的傳票才能寫入總分類帳，且金額必須和分錄一致
CREATE TRIGGER gl_only_posted BEFORE INSERT ON gl_entries
WHEN (SELECT status FROM vouchers WHERE id = NEW.voucher_id) <> 'posted'
  OR NOT EXISTS (SELECT 1 FROM voucher_lines l WHERE l.id = NEW.voucher_line_id AND l.voucher_id = NEW.voucher_id
                 AND l.account_id = NEW.account_id AND l.debit = NEW.debit AND l.credit = NEW.credit)
BEGIN SELECT RAISE(ABORT, 'gl entry must match a posted voucher line'); END;

CREATE TRIGGER vouchers_no_delete BEFORE DELETE ON vouchers
BEGIN SELECT RAISE(ABORT, 'vouchers cannot be deleted; void or reverse instead'); END;

-- 已過帳的傳票：內容完全不能改，只允許「被沖銷」這一個變化
CREATE TRIGGER vouchers_posted_locked BEFORE UPDATE ON vouchers
WHEN OLD.status IN ('posted','reversed') AND (
     NEW.org_id IS NOT OLD.org_id OR NEW.voucher_type IS NOT OLD.voucher_type
  OR NEW.voucher_date IS NOT OLD.voucher_date OR NEW.fiscal_year IS NOT OLD.fiscal_year
  OR NEW.number IS NOT OLD.number OR NEW.description IS NOT OLD.description
  OR NEW.counterparty IS NOT OLD.counterparty OR NEW.total IS NOT OLD.total
  OR NEW.reversal_of_id IS NOT OLD.reversal_of_id OR NEW.created_by IS NOT OLD.created_by
  OR NEW.posted_by IS NOT OLD.posted_by OR NEW.posted_at IS NOT OLD.posted_at
  OR NOT (NEW.status = OLD.status AND NEW.reversed_by_id IS OLD.reversed_by_id
          OR OLD.status = 'posted' AND NEW.status = 'reversed' AND OLD.reversed_by_id IS NULL AND NEW.reversed_by_id IS NOT NULL)
)
BEGIN SELECT RAISE(ABORT, 'posted vouchers are immutable; reverse instead'); END;

-- 作廢的傳票不能再改
CREATE TRIGGER vouchers_void_locked BEFORE UPDATE ON vouchers
WHEN OLD.status = 'void'
BEGIN SELECT RAISE(ABORT, 'void vouchers are immutable'); END;

-- 分錄只有草稿狀態可以變動；送審後就鎖住（退回成草稿才能再改）
CREATE TRIGGER lines_locked_update BEFORE UPDATE ON voucher_lines
WHEN (SELECT status FROM vouchers WHERE id = OLD.voucher_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'lines of posted vouchers are immutable'); END;
CREATE TRIGGER lines_locked_delete BEFORE DELETE ON voucher_lines
WHEN (SELECT status FROM vouchers WHERE id = OLD.voucher_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'lines of posted vouchers are immutable'); END;
CREATE TRIGGER lines_locked_insert BEFORE INSERT ON voucher_lines
WHEN (SELECT status FROM vouchers WHERE id = NEW.voucher_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'lines of posted vouchers are immutable'); END;

-- 過帳時再檢查一次：借貸平衡、合計正確、至少兩行
CREATE TRIGGER vouchers_post_balanced BEFORE UPDATE ON vouchers
WHEN NEW.status = 'posted' AND OLD.status = 'submitted' AND (
     (SELECT COUNT(*) FROM voucher_lines WHERE voucher_id = NEW.id) < 2
  OR (SELECT SUM(debit) FROM voucher_lines WHERE voucher_id = NEW.id) IS NOT NEW.total
  OR (SELECT SUM(credit) FROM voucher_lines WHERE voucher_id = NEW.id) IS NOT NEW.total
  OR NEW.total <= 0
  OR NEW.number IS NULL
)
BEGIN SELECT RAISE(ABORT, 'voucher must be balanced to post'); END;

-- 狀態只能照流程走
CREATE TRIGGER vouchers_status_flow BEFORE UPDATE OF status ON vouchers
WHEN NEW.status <> OLD.status AND NOT (
     (OLD.status = 'draft' AND NEW.status IN ('submitted','void'))
  OR (OLD.status = 'submitted' AND NEW.status IN ('draft','posted'))
  OR (OLD.status = 'posted' AND NEW.status = 'reversed')
)
BEGIN SELECT RAISE(ABORT, 'invalid voucher status change'); END;

-- 分錄的科目和傳票必須屬於同一所學校
CREATE TRIGGER lines_same_org BEFORE INSERT ON voucher_lines
WHEN (SELECT org_id FROM accounts WHERE id = NEW.account_id) IS NOT NEW.org_id
  OR (SELECT org_id FROM vouchers WHERE id = NEW.voucher_id) IS NOT NEW.org_id
BEGIN SELECT RAISE(ABORT, 'line account/voucher must belong to the same org'); END;
`,
  },
  {
    name: '0003_imports',
    sql: String.raw`
-- 第四步：從原會計系統匯入總分類帳
-- 匯入的傳票直接是「已過帳」，並標記來自哪一次匯入。匯入可以整批復原（只限最近一次），
-- 復原時資料庫只允許刪除「正在復原中」那一批的傳票，其他任何已過帳資料仍然刪不掉。

PRAGMA foreign_keys = ON;

CREATE TABLE import_batches (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL REFERENCES orgs(id),
  mode          TEXT NOT NULL CHECK (mode IN ('accounts','full')),   -- 只建立科目／科目＋傳票
  status        TEXT NOT NULL DEFAULT 'staging' CHECK (status IN ('staging','committed','rolling_back','rolled_back','abandoned')),
  source_name   TEXT,
  period_from   TEXT,
  period_to     TEXT,
  line_count    INTEGER NOT NULL DEFAULT 0,
  request_json  TEXT NOT NULL,          -- 科目、期初餘額、預期期末餘額、選項
  result_json   TEXT,                   -- 匯入結果與核對結果
  created_by    TEXT NOT NULL REFERENCES users(id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  committed_at  TEXT,
  rolled_back_by TEXT REFERENCES users(id),
  rolled_back_at TEXT
);
CREATE INDEX idx_import_org ON import_batches(org_id, created_at);

-- 上傳中的分錄（暫存區）：全部傳完、按下確認後才一次寫入傳票
CREATE TABLE import_lines (
  batch_id     TEXT NOT NULL REFERENCES import_batches(id),
  seq          INTEGER NOT NULL,
  number       TEXT NOT NULL,
  voucher_date TEXT NOT NULL,
  fiscal_year  INTEGER NOT NULL,
  voucher_type TEXT NOT NULL,
  description  TEXT NOT NULL,
  account_code TEXT NOT NULL,
  debit        INTEGER NOT NULL DEFAULT 0,
  credit       INTEGER NOT NULL DEFAULT 0,
  memo         TEXT,
  PRIMARY KEY (batch_id, seq)
);
CREATE INDEX idx_import_lines_number ON import_lines(batch_id, number);

ALTER TABLE vouchers ADD COLUMN import_batch_id TEXT REFERENCES import_batches(id);
CREATE INDEX idx_vouchers_import ON vouchers(import_batch_id);
ALTER TABLE accounts ADD COLUMN import_batch_id TEXT;

-- 原本的「不能刪除」保護，加上唯一的例外：正在復原中的匯入批次
DROP TRIGGER gl_no_delete;
CREATE TRIGGER gl_no_delete BEFORE DELETE ON gl_entries
WHEN (SELECT b.status FROM vouchers v JOIN import_batches b ON b.id = v.import_batch_id WHERE v.id = OLD.voucher_id) IS NOT 'rolling_back'
BEGIN SELECT RAISE(ABORT, 'gl_entries is append-only'); END;

DROP TRIGGER vouchers_no_delete;
CREATE TRIGGER vouchers_no_delete BEFORE DELETE ON vouchers
WHEN (SELECT status FROM import_batches WHERE id = OLD.import_batch_id) IS NOT 'rolling_back'
BEGIN SELECT RAISE(ABORT, 'vouchers cannot be deleted; void or reverse instead'); END;

DROP TRIGGER lines_locked_delete;
CREATE TRIGGER lines_locked_delete BEFORE DELETE ON voucher_lines
WHEN (SELECT status FROM vouchers WHERE id = OLD.voucher_id) <> 'draft'
  AND (SELECT b.status FROM vouchers v JOIN import_batches b ON b.id = v.import_batch_id WHERE v.id = OLD.voucher_id) IS NOT 'rolling_back'
BEGIN SELECT RAISE(ABORT, 'lines of posted vouchers are immutable'); END;

-- 匯入的分錄也只能記在明細科目
CREATE TRIGGER lines_postable_account BEFORE INSERT ON voucher_lines
WHEN (SELECT is_postable FROM accounts WHERE id = NEW.account_id) IS NOT 1
BEGIN SELECT RAISE(ABORT, 'lines must use a postable account'); END;
`,
  },
  {
    name: '0004_import_report',
    sql: String.raw`
-- 匯入時「不能匯入」的問題報告（科目、傳票、期初開帳），之後可以從匯入紀錄再匯出 Excel
ALTER TABLE import_batches ADD COLUMN report_json TEXT;
`,
  },
  {
    name: '0005_coa_import',
    sql: String.raw`
-- 用 Excel 匯入會計科目：記錄這次匯入的來源是「原系統總分類帳」(gl) 還是「會計科目 Excel」(coa)
ALTER TABLE import_batches ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'gl';
`,
  },
  {
    name: '0006_parties_voucher_fields',
    sql: String.raw`
-- 客戶供應商對照表，以及傳票的新欄位：
--   傳票表頭：指定傳票號碼（空白＝核准時自動編號，寫在原本的 number 欄）、附件張數
--   傳票分錄：客戶供應商、專案代號
PRAGMA foreign_keys = ON;

CREATE TABLE party_imports (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL REFERENCES orgs(id),
  source_name  TEXT,
  result_json  TEXT,
  report_json  TEXT,
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_party_imports_org ON party_imports(org_id, created_at);

CREATE TABLE parties (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL REFERENCES orgs(id),
  code           TEXT NOT NULL,                 -- 客戶供應商代號（建立後不能改）
  kind           TEXT NOT NULL DEFAULT 'both' CHECK (kind IN ('customer','vendor','both','other')),
  short_name     TEXT NOT NULL,                 -- 簡稱
  full_name      TEXT,                          -- 全稱
  bill_to        TEXT,                          -- 請款客戶（另一筆的代號）
  industry       TEXT,                          -- 行業別
  invoice_method TEXT,                          -- 開立方式
  their_ref      TEXT,                          -- 對方廠商編號
  tax_id         TEXT,                          -- 統一編號
  tax_reg_no     TEXT,                          -- 稅籍編號
  owner          TEXT,                          -- 負責人
  email          TEXT,
  contact        TEXT,                          -- 聯絡人
  title          TEXT,                          -- 職稱
  phone          TEXT,                          -- 電話（聯絡地址）
  mobile         TEXT,
  fax            TEXT,
  pager          TEXT,
  contact_zip    TEXT,
  contact_addr   TEXT,
  lng            REAL,
  lat            REAL,
  ship_zip       TEXT,
  ship_addr      TEXT,
  ship_phone     TEXT,
  invoice_zip    TEXT,
  invoice_addr   TEXT,
  invoice_phone  TEXT,
  note           TEXT,
  is_active      INTEGER NOT NULL DEFAULT 1,
  import_id      TEXT REFERENCES party_imports(id),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (org_id, code)
);
CREATE INDEX idx_parties_org_tax ON parties(org_id, tax_id);

-- 客戶供應商不能刪除，只能停用（傳票的歷史必須保留）；代號不能改
CREATE TRIGGER parties_no_delete BEFORE DELETE ON parties
BEGIN SELECT RAISE(ABORT, 'parties cannot be deleted; deactivate instead'); END;
CREATE TRIGGER parties_code_locked BEFORE UPDATE OF code, org_id ON parties
WHEN NEW.code IS NOT OLD.code OR NEW.org_id IS NOT OLD.org_id
BEGIN SELECT RAISE(ABORT, 'party code cannot be changed'); END;

ALTER TABLE vouchers ADD COLUMN attachments INTEGER NOT NULL DEFAULT 0;
ALTER TABLE voucher_lines ADD COLUMN party_id TEXT REFERENCES parties(id);
ALTER TABLE voucher_lines ADD COLUMN project_code TEXT;
CREATE INDEX idx_lines_party ON voucher_lines(party_id);
CREATE INDEX idx_lines_project ON voucher_lines(org_id, project_code);

-- 分錄的客戶供應商也必須是同一所學校的
CREATE TRIGGER lines_party_same_org BEFORE INSERT ON voucher_lines
WHEN NEW.party_id IS NOT NULL AND (SELECT org_id FROM parties WHERE id = NEW.party_id) IS NOT NEW.org_id
BEGIN SELECT RAISE(ABORT, 'line party must belong to the same org'); END;

-- 已過帳傳票的鎖定加上新的「附件張數」欄位
DROP TRIGGER vouchers_posted_locked;
CREATE TRIGGER vouchers_posted_locked BEFORE UPDATE ON vouchers
WHEN OLD.status IN ('posted','reversed') AND (
     NEW.org_id IS NOT OLD.org_id OR NEW.voucher_type IS NOT OLD.voucher_type
  OR NEW.voucher_date IS NOT OLD.voucher_date OR NEW.fiscal_year IS NOT OLD.fiscal_year
  OR NEW.number IS NOT OLD.number OR NEW.description IS NOT OLD.description
  OR NEW.counterparty IS NOT OLD.counterparty OR NEW.total IS NOT OLD.total
  OR NEW.attachments IS NOT OLD.attachments
  OR NEW.reversal_of_id IS NOT OLD.reversal_of_id OR NEW.created_by IS NOT OLD.created_by
  OR NEW.posted_by IS NOT OLD.posted_by OR NEW.posted_at IS NOT OLD.posted_at
  OR NOT (NEW.status = OLD.status AND NEW.reversed_by_id IS OLD.reversed_by_id
          OR OLD.status = 'posted' AND NEW.status = 'reversed' AND OLD.reversed_by_id IS NULL AND NEW.reversed_by_id IS NOT NULL)
)
BEGIN SELECT RAISE(ABORT, 'posted vouchers are immutable; reverse instead'); END;
`,
  },
];

// 把一份 SQL 切成單一敘述。觸發器的 BEGIN…END 都寫在同一行，所以用「行尾分號」切開即可。
export function splitSql(sql) {
  return sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
    .split(/;\s*\n/).map((s) => s.trim().replace(/;$/, '')).filter((s) => s && !/^PRAGMA\b/i.test(s));
}

let ready = null;

// 每個執行個體只檢查一次；失敗的話下一個請求會重試
export function ensureSchema(db) {
  if (!ready) ready = migrate(db).catch((err) => { ready = null; throw err; });
  return ready;
}

async function migrate(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS _app_migrations (
    name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`).run();
  const done = new Set((await db.prepare('SELECT name FROM _app_migrations').all()).results.map((r) => r.name));
  // 相容：如果以前用 wrangler 指令建過資料表，沿用它的紀錄
  const legacy = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='d1_migrations'").first();
  if (legacy) for (const r of (await db.prepare('SELECT name FROM d1_migrations').all()).results) done.add(r.name.replace(/\.sql$/, ''));

  for (const m of MIGRATIONS) {
    if (done.has(m.name)) continue;
    const stmts = splitSql(m.sql).map((s) => db.prepare(s));
    try {
      // 第一行先登記版本：兩個請求同時升級時，後到的會因主鍵重複而整批取消，不會重複建立
      await db.batch([db.prepare('INSERT INTO _app_migrations (name) VALUES (?)').bind(m.name), ...stmts]);
    } catch (err) {
      const again = await db.prepare('SELECT 1 FROM _app_migrations WHERE name = ?').bind(m.name).first();
      if (!again) throw err;
    }
  }
}
