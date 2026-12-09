/* عرض كلمة المرور لمالك النظام (بموافقة صريحة من المالك): نسخة مشفّرة AES-GCM بمفتاح سرّ الـ Worker،
   للمالك وحده، تُسجَّل كل مرة، وتُحفظ عند التعيين والتغيير وأول دخول ناجح. الخادم الحقيقي على SQLite مؤقتة.
   الاستخدام: node test/password-view.test.mjs */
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


const KEY = 'test-key-0123456789-abcdefghijklmnopqrstuvwxyz';
{
  // 1) بلا مفتاح: لا يُحفظ شيء والنقطة تقول «غير مفعّلة»
  const env = makeEnv();
  const c = await call(env, 'POST', '/api/users', 't-owner', { name: 'سالم', username: 'salem', role: 'staff', active: true, password: 'Salem#2026x' });
  const sid = c.data && c.data.users && c.data.users.find((u) => u.username === 'salem').id;
  const v = await call(env, 'GET', `/api/users/${sid}/password`, 't-owner');
  ok(c.status === 200 && v.status === 200 && v.data.available === false && v.data.reason === 'no_key', 'بلا مفتاح PASSWORD_VIEW_KEY: الميزة معطّلة ولا يُحفظ شيء', v.data);
  ok(!rows(env, "SELECT name FROM sqlite_master WHERE name = 'user_password_view'").length || !rows(env, 'SELECT * FROM user_password_view').length, 'بلا مفتاح: لا نسخ محفوظة');
}
{
  const env = makeEnv(); env.PASSWORD_VIEW_KEY = KEY;
  // 2) إنشاء مستخدم: تُحفظ مشفّرة (ليست نصاً واضحاً) ويراها المالك
  const c = await call(env, 'POST', '/api/users', 't-owner', { name: 'سالم', username: 'salem', role: 'staff', active: true, password: 'Salem#2026x' });
  const sid = c.data.users.find((u) => u.username === 'salem').id;
  const raw = one(env, 'SELECT enc FROM user_password_view WHERE user_id = ?', sid);
  ok(raw && /^v1:/.test(raw.enc) && !raw.enc.includes('Salem#2026x'), 'إنشاء مستخدم: تُحفظ نسخة مشفّرة (لا نص واضح في القاعدة)', raw);
  const v = await call(env, 'GET', `/api/users/${sid}/password`, 't-owner');
  ok(v.status === 200 && v.data.available === true && v.data.password === 'Salem#2026x', 'المالك يرى كلمة المرور', v.data);
  // 3) غير المالك مرفوض (مدير آخر، موظف، بلا جلسة)
  const a = await call(env, 'GET', `/api/users/${sid}/password`, 't-adm');
  const s = await call(env, 'GET', `/api/users/${sid}/password`, 't-st');
  const n = await call(env, 'GET', `/api/users/${sid}/password`, '');
  ok(a.status === 403 && s.status === 403 && (n.status === 401 || n.status === 403) && !JSON.stringify([a.data, s.data, n.data]).includes('Salem#2026x'), 'مدير آخر وموظف وبلا جلسة: مرفوض ولا تُكشف', [a.status, s.status, n.status]);
  // 4) كل عرض يُسجَّل
  const act = rows(env, 'SELECT data FROM activity').map((r) => JSON.parse(r.data)).filter((e) => e.action === 'password-view');
  ok(act.length === 1 && /سالم/.test(act[0].details[0]) && act[0].userId === 'u-own', 'كل عرض لكلمة مرور يُسجَّل في سجل التحديثات', act);
  // 5) تغيير كلمة المرور من المالك يحدّثها
  await call(env, 'POST', '/api/users', 't-owner', { id: sid, name: 'سالم', username: 'salem', role: 'staff', active: true, password: 'NewPass#77z' });
  ok((await call(env, 'GET', `/api/users/${sid}/password`, 't-owner')).data.password === 'NewPass#77z', 'تعيين كلمة جديدة: المعروضة تتحدث');
  // 6) مستخدم قديم (بلا نسخة): «غير متاحة»، ثم بعد دخوله الناجح تظهر — والدخول الخاطئ لا يحفظ شيئاً
  const before = await call(env, 'GET', '/api/users/u-st/password', 't-owner');
  ok(before.data.available === false && before.data.reason === 'not_saved', 'مستخدم قديم: غير متاحة قبل دخوله', before.data);
  await call(env, 'POST', '/api/users', 't-owner', { id: 'u-st', name: 'موظف', username: 'st', role: 'staff', active: true, password: 'Staff#Pass1' });
  env.DB.db.prepare("DELETE FROM user_password_view WHERE user_id = 'u-st'").run();   // كأنها كلمة قديمة قبل الميزة
  const bad = await call(env, 'POST', '/api/login', '', { username: 'st', password: 'wrong-pass' });
  ok(bad.data && bad.data.ok === false && !one(env, "SELECT 1 AS x FROM user_password_view WHERE user_id = 'u-st'"), 'دخول بكلمة خاطئة: لا يُحفظ شيء');
  const good = await call(env, 'POST', '/api/login', '', { username: 'st', password: 'Staff#Pass1' });
  const after = await call(env, 'GET', '/api/users/u-st/password', 't-owner');
  ok(good.data && good.data.ok === true && after.data.available === true && after.data.password === 'Staff#Pass1', 'بعد أول دخول ناجح: تظهر كلمة المرور الحالية للمالك', after.data);
  // 7) تغيير المستخدم كلمة مروره بنفسه
  const cp = await call(env, 'POST', '/api/change-password', good.data.token, { currentPassword: 'Staff#Pass1', newPassword: 'Mine#Changed9' });
  ok(cp.status === 200 && (await call(env, 'GET', '/api/users/u-st/password', 't-owner')).data.password === 'Mine#Changed9', 'تغيير الموظف كلمة مروره بنفسه: المعروضة تتحدث');
  // 8) مفتاح مختلف: لا تُفك (لا كشف بمفتاح خاطئ)
  env.PASSWORD_VIEW_KEY = KEY + '-other';
  const wk = await call(env, 'GET', '/api/users/u-st/password', 't-owner');
  ok(wk.data.available === false && wk.data.reason === 'undecryptable', 'بمفتاح آخر: لا تُفك', wk.data);
  env.PASSWORD_VIEW_KEY = KEY;
  // 9) حذف المستخدم يحذف نسخته
  await call(env, 'DELETE', `/api/users/${sid}`, 't-owner');
  ok(!one(env, 'SELECT 1 AS x FROM user_password_view WHERE user_id = ?', sid), 'حذف المستخدم يحذف نسخته المشفّرة');
}

console.log(`\n=== password-view: PASS=${pass}  FAIL=${fail} ===`);
process.exit(fail ? 1 : 0);
