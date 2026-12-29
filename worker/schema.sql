-- ============================================================================
-- أصالة نجد | نظام إدارة طلبات المجالس — قاعدة بيانات Cloudflare D1
-- شغّل هذا الملف كاملاً مرة واحدة في: Workers & Pages > D1 > (قاعدتك) > Console
-- (يمكن إعادة تشغيله بأمان)
-- المستخدم الأول يُنشأ عند أول طلب على قاعدة خالية، وكلمة مروره الأولى تأتي حصرياً من
-- متغير بيئة الخادم `ADMIN_INIT_PASSWORD` (لا كلمة مرور افتراضية ثابتة في الكود).
-- يُفرض تغيير كلمة المرور عند أول دخول.
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'staff',
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  parent_id     TEXT,
  rate          REAL,
  parent_rate   REAL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS settings (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  data       TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id         TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,
  number        INTEGER,
  status        TEXT,
  customer_name TEXT,
  created_by    TEXT,
  created_at    TEXT,
  data          TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders(created_at);
CREATE INDEX IF NOT EXISTS orders_number_idx ON orders(number);

CREATE TABLE IF NOT EXISTS activity (
  id   TEXT PRIMARY KEY,
  at   TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_at_idx ON activity(at);

-- محاولات الدخول الفاشلة (الحد من تخمين كلمات المرور). يُنشئه الـ Worker تلقائياً أيضاً.
CREATE TABLE IF NOT EXISTS login_fail (
  k        TEXT PRIMARY KEY,   -- u:<اسم المستخدم> أو ip:<العنوان>
  n        INTEGER NOT NULL,
  first_at TEXT NOT NULL,
  until    TEXT
);

CREATE TABLE IF NOT EXISTS counters (
  key   TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

-- عدّاد أرقام الطلبات (أول طلب = 1001)
INSERT OR IGNORE INTO counters (key, value) VALUES ('order_no', 1000);

-- ============================================================================
-- بوابة العميل: جدول مستقل (لا يمس الطلبات/المستخدمين). الرقم العام تسلسلي
-- (أول رقم = MJ-26000127)، والتوكن عشوائي آمن منفصل يُولَّد في الـ Worker.
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_designs (
  id                TEXT PRIMARY KEY,
  public_no         INTEGER UNIQUE,
  token             TEXT UNIQUE,
  status            TEXT NOT NULL DEFAULT 'draft',
  design            TEXT NOT NULL,
  customer_name     TEXT,
  customer_phone    TEXT,
  contact_requested INTEGER NOT NULL DEFAULT 0,
  order_id          TEXT,
  order_number      INTEGER,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  expires_at        TEXT
);
CREATE INDEX IF NOT EXISTS designs_token_idx ON customer_designs(token);
CREATE INDEX IF NOT EXISTS designs_public_idx ON customer_designs(public_no);

-- عدّاد أرقام التصاميم (أول رقم = MJ-26000127)
INSERT OR IGNORE INTO counters (key, value) VALUES ('design_no', 26000126);

-- الإعدادات الافتراضية
INSERT OR IGNORE INTO settings (id, data, updated_at) VALUES (1,
  '{"shopName":"أصالة نجد","phone":"","address":"","currency":"ر.س","vatEnabled":true,"vatRate":15,"vatNumber":"","invoiceNote":"","cornerMode":"deduct"}',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- الأصناف الافتراضية
INSERT OR IGNORE INTO items (id, data, updated_at) VALUES
  ('sofa-qatifa',  '{"id":"sofa-qatifa","name":"كنب عربي - قطيفة","category":"sofa","unit":"m","price":450,"depth":0.8,"fabric":"قطيفة","color":"#8b5a2b","active":true}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('sofa-mukhmal', '{"id":"sofa-mukhmal","name":"كنب عربي - مخمل","category":"sofa","unit":"m","price":550,"depth":0.8,"fabric":"مخمل","color":"#5b2c6f","active":true}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('sofa-jild',    '{"id":"sofa-jild","name":"كنب عربي - جلد","category":"sofa","unit":"m","price":700,"depth":0.85,"fabric":"جلد طبيعي","color":"#2c3e50","active":true}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('sofa-kattan',  '{"id":"sofa-kattan","name":"كنب عربي - كتان","category":"sofa","unit":"m","price":400,"depth":0.75,"fabric":"كتان","color":"#a67c52","active":true}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('acc-balot',    '{"id":"acc-balot","name":"طاولة بلوت","category":"acc","unit":"pc","price":350,"w":0.9,"h":0.6,"shape":"rect","color":"#6d4c41","active":true}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('acc-marka',    '{"id":"acc-marka","name":"مركى","category":"acc","unit":"pc","price":80,"w":0.6,"h":0.35,"shape":"rect","color":"#c0392b","active":true}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('acc-mkhada',   '{"id":"acc-mkhada","name":"مخدة","category":"acc","unit":"pc","price":45,"w":0.45,"h":0.45,"shape":"rect","color":"#d35400","active":true}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('acc-side',     '{"id":"acc-side","name":"طاولة جانبية","category":"acc","unit":"pc","price":120,"w":0.5,"h":0.5,"shape":"circle","color":"#7f8c8d","active":true}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- ═══════════════════ تحليلات لوحة المالك ═══════════════════
-- جدول عدّادات مجمّعة فقط: يوم + اسم حدث + بُعد اختياري + رقم.
-- لا اسم عميل ولا رقم جوال ولا عنوان IP ولا بصمة جهاز ولا مُعرّف جلسة:
-- ما يُخزَّن هنا لا يصلح لربط أي حدث بهوية أحد. تُنشأ تلقائياً من الخادم
-- (ensureAnalytics) وهذا السطر لتوثيق المخطط فقط.
CREATE TABLE IF NOT EXISTS analytics_events (
  day  TEXT    NOT NULL,
  name TEXT    NOT NULL,
  dim  TEXT    NOT NULL DEFAULT '',
  n    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, name, dim)
);
CREATE INDEX IF NOT EXISTS analytics_events_name_day_idx ON analytics_events(name, day);

-- Permission Manager tables (idempotent)
-- ============================================================================
-- Permission Manager — Migration 001: permission tables
-- Safe/idempotent. Run on an existing D1 database. No data changes.
-- ============================================================================

CREATE TABLE IF NOT EXISTS user_permissions (
  user_id    TEXT NOT NULL,
  permission TEXT NOT NULL,
  value      INTEGER NOT NULL CHECK (value IN (0, 1)),
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, permission),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS user_permissions_user_idx ON user_permissions(user_id);
CREATE INDEX IF NOT EXISTS user_permissions_perm_idx ON user_permissions(permission);

CREATE TABLE IF NOT EXISTS permission_audit (
  id             TEXT PRIMARY KEY,
  at             TEXT NOT NULL,
  actor_user_id  TEXT,
  actor_name     TEXT,
  target_user_id TEXT,
  target_name    TEXT,
  change_type    TEXT NOT NULL CHECK (change_type IN ('permission', 'role', 'active', 'defaults_restore')),
  permission     TEXT,
  old_value      TEXT,
  new_value      TEXT,
  reason         TEXT
  -- بلا مفاتيح أجنبية عمداً: السجل للإلحاق فقط (المشغّلان أدناه يمنعان أي UPDATE)، و ON DELETE SET NULL
  -- يُنفَّذ UPDATE فيُفشل حذف أي مستخدم ورد في السجل. المعرّف والاسم يُحفظان نصّاً ويبقيان بعد الحذف.
);

CREATE INDEX IF NOT EXISTS permission_audit_target_idx ON permission_audit(target_user_id);
CREATE INDEX IF NOT EXISTS permission_audit_at_idx ON permission_audit(at);

-- Append-only protection for permission_audit (database-level).
CREATE TRIGGER IF NOT EXISTS permission_audit_no_update
BEFORE UPDATE ON permission_audit
BEGIN
  SELECT RAISE(ABORT, 'permission_audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS permission_audit_no_delete
BEFORE DELETE ON permission_audit
BEGIN
  SELECT RAISE(ABORT, 'permission_audit is append-only');
END;

-- ============================================================================
-- نظام إدارة طلبات المجالس — جدول المصروفات (الهجرة 002)
-- آمن للتكرار (idempotent). لا يضيف بيانات افتراضية ولا يعدل بيانات قائمة.
-- ============================================================================

CREATE TABLE IF NOT EXISTS expenses (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  amount        REAL NOT NULL DEFAULT 0,
  category      TEXT,
  note          TEXT,
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL, expense_date TEXT, order_id TEXT
  -- created_by بلا مفتاح أجنبي (مثل orders.created_by): المصروف يبقى منسوباً لصاحبه بعد حذفه.
  -- (NOT NULL مع ON DELETE SET NULL كان يُفشل حذف أي مستخدم له مصروفات)
  -- expense_date (YYYY-MM-DD) تاريخ المصروف نفسه، وorder_id ربط اختياري بطلب (الهجرة 004)
);

CREATE INDEX IF NOT EXISTS expenses_created_at_idx ON expenses(created_at);
CREATE INDEX IF NOT EXISTS expenses_created_by_idx ON expenses(created_by);

-- ============================================================================
-- إشعارات واتساب اليدوية (الهجرة 005) — wa.me مجاني، الإرسال بيد المستخدم. آمن للتكرار.
-- ============================================================================

CREATE TABLE IF NOT EXISTS wa_recipients (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL UNIQUE,            -- صيغة دولية أرقاماً فقط بلا + (مثل 9665XXXXXXXX)
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- الحد الأقصى 20 مستلماً على مستوى القاعدة أيضاً (حماية إضافية من السباق بين طلبين)
CREATE TRIGGER IF NOT EXISTS wa_recipients_max
BEFORE INSERT ON wa_recipients
WHEN (SELECT COUNT(*) FROM wa_recipients) >= 20
BEGIN
  SELECT RAISE(ABORT, 'wa_recipients limit 20');
END;

CREATE TABLE IF NOT EXISTS wa_event_recipients (
  event_type   TEXT NOT NULL CHECK (event_type IN ('order_created', 'payment_received', 'expense_created', 'order_status')),
  recipient_id TEXT NOT NULL,
  PRIMARY KEY (event_type, recipient_id)
  -- بلا مفتاح أجنبي: الحذف يتم صراحةً من الخادم في نفس الدفعة مع حذف المستلم
);
CREATE INDEX IF NOT EXISTS wa_event_recipients_rcpt_idx ON wa_event_recipients(recipient_id);

CREATE TABLE IF NOT EXISTS wa_templates (
  event_type TEXT PRIMARY KEY CHECK (event_type IN ('order_created', 'payment_received', 'expense_created', 'order_status')),
  body       TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wa_events (
  id              TEXT PRIMARY KEY,           -- ثابت من الحدث نفسه (مثل order_created:<id>) فلا يتكرر
  type            TEXT NOT NULL,
  order_id        TEXT,
  order_number    INTEGER,
  ref_id          TEXT,                       -- معرّف الدفعة أو المصروف
  data            TEXT NOT NULL,              -- قيم متغيرات القالب وقت الحدث (JSON)
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'dismissed')),
  created_by      TEXT,
  created_by_name TEXT,
  created_at      TEXT NOT NULL,
  handled_by      TEXT,
  handled_at      TEXT
);
CREATE INDEX IF NOT EXISTS wa_events_created_idx ON wa_events(created_at);
CREATE INDEX IF NOT EXISTS wa_events_status_idx ON wa_events(status);

CREATE TABLE IF NOT EXISTS wa_sends (
  id              TEXT PRIMARY KEY,
  event_id        TEXT,
  event_type      TEXT NOT NULL,
  order_number    INTEGER,
  message         TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'finished')),
  created_by      TEXT,
  created_by_name TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS wa_sends_created_idx ON wa_sends(created_at);

CREATE TABLE IF NOT EXISTS wa_log (
  id             TEXT PRIMARY KEY,
  send_id        TEXT NOT NULL,
  seq            INTEGER NOT NULL,            -- ترتيب المستلم داخل الجلسة (1 من N)
  recipient_id   TEXT,
  recipient_name TEXT NOT NULL,               -- نسخة نصية تبقى بعد حذف المستلم
  phone          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'opened', 'confirmed', 'skipped', 'failed')),
  opened_at      TEXT,                        -- وقت فتح المحادثة (آخر فتح)
  confirmed_at   TEXT,                        -- وقت تأكيد المستخدم يدوياً — لا تأكيد من واتساب
  updated_by     TEXT,
  updated_at     TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS wa_log_send_idx ON wa_log(send_id);
CREATE INDEX IF NOT EXISTS wa_log_created_idx ON wa_log(created_at);

-- ربط مستلمي واتساب بالمستخدمين (الهجرة 006): مستلم واحد على الأكثر لكل مستخدم.
-- الرقم والأحداث في صف wa_recipients نفسه؛ هذا الجدول يحفظ الربط فقط (حذف المستخدم يحذف مستلمه في الخادم).
CREATE TABLE IF NOT EXISTS wa_recipient_users (
  recipient_id TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL UNIQUE
);

-- فتح الموظفين للتطبيق (007): صف لكل موظف في كل يوم بتوقيت المحل. n = مرات الفتح
-- (فتح جديد بعد غياب 30 دقيقة؛ المزامنة الدورية لا تُحتسب)، و first_at/last_at أول وآخر نشاط في اليوم.
CREATE TABLE IF NOT EXISTS staff_visits (
  day      TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  n        INTEGER NOT NULL DEFAULT 1,
  first_at TEXT NOT NULL,
  last_at  TEXT NOT NULL,
  PRIMARY KEY (day, user_id)
);

-- عهدة الموظف (008): كل مبلغ يستلمه موظف (user_id) ليصرف منه. created_by من سجّله (هو أو المالك)،
-- وcreated_at وقت التسجيل تلقائياً. مصروفات الموظف المسجّلة بعد أول استلام تُخصم من الرصيد.
CREATE TABLE IF NOT EXISTS custody_receipts (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  amount     REAL NOT NULL DEFAULT 0,
  note       TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS custody_receipts_user_idx ON custody_receipts(user_id);

-- المشتريات (009): فاتورة مورد واحدة لكل صف. data = JSON: البنود (الاسم، الرمز، الكمية، الوحدة، سعر الوحدة
-- قبل الضريبة بعد الخصم، الضريبة، الإجمالي، الفئة، الصنف المرتبط) والإجماليات. للإدارة فقط (costs.view_all).
CREATE TABLE IF NOT EXISTS purchases (
  id           TEXT PRIMARY KEY,
  supplier     TEXT NOT NULL,
  invoice_no   TEXT,
  invoice_date TEXT,
  data         TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS purchases_date_idx ON purchases(invoice_date);

-- عرض كلمة المرور للمالك (010) — بموافقة صريحة من المالك (2026-12-09): نسخة مشفّرة AES-GCM قابلة للفك من كلمة مرور
-- كل مستخدم، يراها مالك النظام وحده (يُسجَّل كل عرض). مفتاح التشفير سرّ الـ Worker ‏PASSWORD_VIEW_KEY، لا في القاعدة،
-- فالقاعدة أو نسختها الاحتياطية وحدها لا تكشف شيئاً. بدون المفتاح لا يُحفظ شيء. التحقق من الدخول يبقى بـ password_hash.
CREATE TABLE IF NOT EXISTS user_password_view (
  user_id    TEXT PRIMARY KEY,
  enc        TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- مستحقات الموظفين (011) — بموافقة صريحة من المالك (2026-12-14): أتعاب ومشاوير تُستحق لموظف وتُصرف لاحقاً.
-- status: due (غير مصروف) أو paid. عند الصرف يُنشأ مصروف في expenses (expense_id) باسم من صرف ومربوط بالطلب إن وُجد،
-- فالمستحق نفسه لا يُحسب مصروفاً حتى يُصرف. حذف ذلك المصروف يعيد مستحقاته «غير مصروفة».
CREATE TABLE IF NOT EXISTS staff_dues (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  amount     REAL NOT NULL DEFAULT 0,
  note       TEXT NOT NULL,
  due_date   TEXT NOT NULL,
  order_id   TEXT,
  status     TEXT NOT NULL DEFAULT 'due',
  paid_at    TEXT,
  paid_by    TEXT,
  expense_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS staff_dues_user_idx ON staff_dues(user_id);
CREATE INDEX IF NOT EXISTS staff_dues_expense_idx ON staff_dues(expense_id);

-- المعارض (012) — بموافقة صريحة من المالك (2026-12-29): كل معرض صف واحد، وdata = JSON: العنوان والملاحظات والوثائق
-- (رخصة البلدية، العدادات، الدفاع المدني، الإيجار… لكل منها الرقم وتاريخ الإصدار والانتهاء وسجل التجديد). للمديرين فقط.
CREATE TABLE IF NOT EXISTS showrooms (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  sort       INTEGER NOT NULL DEFAULT 0,
  data       TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
