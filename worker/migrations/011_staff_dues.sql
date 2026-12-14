-- ============================================================================
-- Migration 011: staff dues (fees owed to an employee, paid later) — approved explicitly by the owner, 2026-12-14
--
-- Adds one new, independent table (+2 indexes). No existing table or row is changed.
-- Idempotent (CREATE ... IF NOT EXISTS): safe to run more than once.
-- deploy-cloudflare.ps1 runs schema.sql (which contains this table) on every
-- deploy, and the Worker also creates it on first use, so no manual step is needed.
-- ============================================================================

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
