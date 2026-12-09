-- ============================================================================
-- Migration 010: owner-only password view (approved explicitly by the owner, 2026-12-09)
--
-- Adds one new, independent table. No existing table or row is changed.
-- Idempotent (CREATE TABLE IF NOT EXISTS): safe to run more than once.
-- deploy-cloudflare.ps1 runs schema.sql (which contains this table) on every
-- deploy, and the Worker also creates it on first use, so no manual step is needed.
-- Values are AES-GCM ciphertext; the key is the Worker secret PASSWORD_VIEW_KEY.
-- ============================================================================

-- عرض كلمة المرور للمالك (010) — بموافقة صريحة من المالك (2026-12-09): نسخة مشفّرة AES-GCM قابلة للفك من كلمة مرور
-- كل مستخدم، يراها مالك النظام وحده (يُسجَّل كل عرض). مفتاح التشفير سرّ الـ Worker ‏PASSWORD_VIEW_KEY، لا في القاعدة،
-- فالقاعدة أو نسختها الاحتياطية وحدها لا تكشف شيئاً. بدون المفتاح لا يُحفظ شيء. التحقق من الدخول يبقى بـ password_hash.
CREATE TABLE IF NOT EXISTS user_password_view (
  user_id    TEXT PRIMARY KEY,
  enc        TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
