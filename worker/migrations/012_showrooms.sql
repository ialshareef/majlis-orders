-- ============================================================================
-- Migration 012: showrooms and their documents — approved explicitly by the owner, 2026-12-29
--
-- Adds one new, independent table. No existing table or row is changed.
-- Idempotent (CREATE TABLE IF NOT EXISTS): safe to run more than once.
-- deploy-cloudflare.ps1 runs schema.sql (which contains this table) on every
-- deploy, and the Worker also creates it on first use, so no manual step is needed.
-- ============================================================================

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
