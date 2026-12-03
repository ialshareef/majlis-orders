/* تجاهل تنبيهات واتساب دفعة واحدة (POST /api/wa/events-dismiss) على الخادم الحقيقي وSQLite مؤقتة:
   الصلاحية، الحدود، المعلّق فقط، لا حذف. الاستخدام: node test/wa-bulk-dismiss.test.mjs */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { SqliteD1 } from './_d1-sqlite.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const workerSrc = read('worker/worker.js');
const mod = await import('data:text/javascript;base64,' + Buffer.from(workerSrc, 'utf8').toString('base64'));
const worker = mod.default;
const { waNormalizePhone, waLink, waRender, WA_DEFAULT_TEMPLATES, hasPerm, ROLE_PERMISSIONS } = mod;

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log('PASS  ' + name); } else { fail++; console.log('FAIL  ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 400) : '')); } };

const SCHEMA = read('worker/schema.sql');
const M005 = read('worker/migrations/005_whatsapp_notifications.sql');
const T0 = '2026-11-01T08:00:00.000Z';
const FUT = new Date(Date.now() + 86400000).toISOString();

/* ---------------- بيئة الخادم ---------------- */
function makeEnv() {
  const DB = new SqliteD1();
  DB.exec(SCHEMA);
  DB.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0');
  const U = [['u-own', 'owner', 'المالك', 'admin'], ['u-adm', 'adm', 'مدير', 'admin'], ['u-st', 'st', 'موظف', 'staff'], ['u-mb', 'mb', 'مندوب', 'mandoub'],
    ['u-v', 'v', 'مشاهد', 'staff'], ['u-m', 'm', 'مدير الخدمة', 'staff'], ['u-s', 's', 'مُرسِل', 'staff']];
  for (const [id, un, n, r] of U) {
    DB.db.prepare('INSERT INTO users (id, username, name, password_hash, role, active, created_at) VALUES (?,?,?,?,?,1,?)').run(id, un, n, 'x', r, T0);
    DB.db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?,?,?,?)').run('t-' + un, id, T0, FUT);
  }
  // منح مستقل: كل موظف صلاحية واحدة فقط (يمنحها المدير — updated_by مدير)
  const grant = (u, p) => DB.db.prepare('INSERT INTO user_permissions (user_id, permission, value, updated_by, updated_at) VALUES (?,?,1,?,?)').run(u, p, 'u-own', T0);
  grant('u-v', 'notifications.whatsapp.view');
  grant('u-m', 'notifications.whatsapp.manage');
  grant('u-s', 'notifications.whatsapp.send');
  return { DB, OWNER_USER_ID: 'u-own', ALLOWED_ORIGIN: 'https://x.test' };
}
const call = async (env, method, p, token, body) => {
  const res = await worker.fetch(new Request('https://x.test' + p, {
    method, headers: { 'x-session-token': token || '', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  }), env);
  let data = null; try { data = await res.json(); } catch (_) { /* */ }
  return { status: res.status, data };
};
const rows = (env, sql, ...a) => env.DB.db.prepare(sql).all(...a);
const one = (env, sql, ...a) => env.DB.db.prepare(sql).get(...a);

{
  const env = makeEnv();
  env.DB.exec("INSERT INTO orders (id, number, status, customer_name, created_by, created_at, data, updated_at) VALUES ('o1',1001,'new','عميل','u-own','2026-11-01','{}','2026-11-01')");
  const ins = (id, st, at) => env.DB.db.prepare("INSERT INTO wa_events (id, type, order_id, order_number, ref_id, data, status, created_by, created_by_name, created_at) VALUES (?, 'order_created', 'o1', 1001, NULL, '{}', ?, 'u-own', 'المالك', ?)").run(id, st, at);
  ins('e1', 'pending', '2026-11-01T08:00:00.000Z'); ins('e2', 'pending', '2026-11-02T08:00:00.000Z'); ins('e3', 'pending', '2026-11-03T08:00:00.000Z'); ins('e4', 'done', '2026-11-01T09:00:00.000Z');
  const st = (id) => one(env, 'SELECT status FROM wa_events WHERE id = ?', id).status;
  ok((await call(env, 'POST', '/api/wa/events-dismiss', 't-v', { ids: ['e1'] })).status === 403 && st('e1') === 'pending', 'bulk: صلاحية العرض وحدها لا تكفي للتجاهل (403)');
  ok((await call(env, 'POST', '/api/wa/events-dismiss', 't-owner', { ids: [] })).status === 400, 'bulk: قائمة فارغة مرفوضة (400)');
  ok((await call(env, 'POST', '/api/wa/events-dismiss', 't-owner', { ids: Array.from({ length: 301 }, (_, i) => 'x' + i) })).status === 400, 'bulk: أكثر من 300 مرفوض');
  const r = await call(env, 'POST', '/api/wa/events-dismiss', 't-owner', { ids: ['e1', 'e2', 'e4', 'nope', 'e1'] });
  ok(r.status === 200 && r.data.dismissed === 2 && st('e1') === 'dismissed' && st('e2') === 'dismissed', 'bulk: المالك يتجاهل المعلّق المحدد فقط (2)', r.data);
  ok(st('e4') === 'done' && st('e3') === 'pending', 'bulk: المعالَج لا يتغير وغير المحدد يبقى معلّقاً');
  ok(rows(env, 'SELECT id FROM wa_events').length === 4, 'bulk: لا يُحذف أي تنبيه');
  ok(one(env, "SELECT handled_by FROM wa_events WHERE id = 'e1'").handled_by === 'u-own', 'bulk: يُسجَّل من تجاهل');
}

console.log(`\n=== wa-bulk-dismiss: PASS=${pass}  FAIL=${fail} ===`);
process.exit(fail ? 1 : 0);
