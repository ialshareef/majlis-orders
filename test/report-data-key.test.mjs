/* نقطة قراءة بيانات التقارير بمفتاح مؤقت (/api/report-data-key): 404 بلا السر، رفض المفتاح الخاطئ، ولا كلمات مرور في الرد.
   الاستخدام: node test/report-data-key.test.mjs */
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
  env.DB.exec("INSERT INTO orders (id, number, status, customer_name, created_by, created_at, data, updated_at) VALUES ('o1',1150,'new','عميل','u-own','2026-12-01','{\"x\":1}','2026-12-01')");
  const get = (key) => worker.fetch(new Request('https://x.test/api/report-data-key', { headers: key === undefined ? {} : { 'X-Import-Key': key } }), env).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));
  ok((await get('anything')).status === 404, 'بلا السر PURCHASE_IMPORT_KEY: النقطة غير موجودة (404)');
  env.PURCHASE_IMPORT_KEY = 'k'.repeat(40);
  ok((await get('wrong-key')).status === 403 && (await get(undefined)).status === 403, 'مفتاح خاطئ أو غائب: مرفوض (403)');
  const r = await get('k'.repeat(40));
  const txt = JSON.stringify(r.data);
  ok(r.status === 200 && r.data.orders.length === 1 && r.data.users.length >= 1 && r.data.ownerId === 'u-own', 'بالمفتاح الصحيح: الطلبات والمستخدمون ورقم المالك', { status: r.status });
  ok(!/password|pbkdf2|token|session/i.test(txt), 'لا كلمات مرور ولا بصمات ولا جلسات في الرد');
}

console.log(`\n=== report-data-key: PASS=${pass}  FAIL=${fail} ===`);
process.exit(fail ? 1 : 0);
