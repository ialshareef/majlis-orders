/* المعارض ووثائقها على الخادم الحقيقي وSQLite مؤقتة: المعرضان الافتراضيان، الإضافة والتعديل والحذف، الوثائق،
   «جددت» وسجله، والصلاحية للمديرين فقط. الاستخدام: node test/showrooms.test.mjs */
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
  const C = (tok, m, p, b) => call(env, m, p, tok, b);
  // أول فتح: المعرضان الافتراضيان
  const l0 = await C('t-adm', 'GET', '/api/showrooms');
  ok(l0.status === 200 && l0.data.showrooms.map((s) => s.name).join() === 'المعرض الصغير,المعرض الكبير', 'أول فتح: «المعرض الصغير» و«المعرض الكبير» جاهزان (والمدير العادي يصل)', l0.data);
  ok((await C('t-st', 'GET', '/api/showrooms')).status === 403 && (await C('t-mb', 'GET', '/api/showrooms')).status === 403 && (await C('', 'GET', '/api/showrooms')).status === 401, 'الموظف والمندوب وبلا جلسة: مرفوض');
  const small = l0.data.showrooms[0].id;
  // تعديل الاسم والعنوان، وإضافة معرض ثالث ثم حذفه
  ok((await C('t-owner', 'PUT', '/api/showrooms/' + small, { name: 'معرض الملز', address: 'الرياض — الملز', notes: 'قرب الإشارة' })).status === 200, 'تعديل اسم المعرض وعنوانه');
  const n3 = await C('t-owner', 'POST', '/api/showrooms', { name: 'معرض جدة' });
  ok(n3.status === 200 && (await C('t-owner', 'GET', '/api/showrooms')).data.showrooms.length === 3, 'إضافة معرض جديد');
  ok((await C('t-owner', 'POST', '/api/showrooms', { name: '' })).status === 400, 'اسم المعرض مطلوب');
  ok((await C('t-owner', 'DELETE', '/api/showrooms/' + n3.data.id)).status === 200 && (await C('t-owner', 'GET', '/api/showrooms')).data.showrooms.length === 2, 'حذف معرض');
  // وثيقة: إضافة وتعديل وتحقق
  const d1 = await C('t-owner', 'POST', `/api/showrooms/${small}/docs`, { type: 'electric', label: 'عداد الكهرباء', number: '1234567', issued: '2025-12-01', expiry: '2026-12-01' });
  ok(d1.status === 200, 'إضافة وثيقة (عداد الكهرباء برقمه وتاريخيه)');
  ok((await C('t-owner', 'POST', `/api/showrooms/${small}/docs`, { label: '' })).status === 400 && (await C('t-owner', 'POST', `/api/showrooms/${small}/docs`, { label: 'x', expiry: '2026-99-99' })).status === 400, 'تحقق: اسم الوثيقة مطلوب والتاريخ الخاطئ مرفوض');
  ok((await C('t-owner', 'PUT', `/api/showrooms/${small}/docs/${d1.data.id}`, { number: '7654321' })).status === 200, 'تعديل رقم الوثيقة');
  // «جددت»: تاريخ جديد بعد القديم، مع سجل
  ok((await C('t-owner', 'POST', `/api/showrooms/${small}/docs/${d1.data.id}/renew`, { expiry: '2026-06-01' })).status === 400, 'التجديد بتاريخ قبل الحالي مرفوض');
  const rn = await C('t-adm', 'POST', `/api/showrooms/${small}/docs/${d1.data.id}/renew`, { expiry: '2027-12-01' });
  const doc = (await C('t-owner', 'GET', '/api/showrooms')).data.showrooms.find((s) => s.id === small).docs[0];
  ok(rn.status === 200 && doc.expiry === '2027-12-01' && doc.number === '7654321' && doc.history.length === 1 && doc.history[0].from === '2026-12-01' && doc.history[0].to === '2027-12-01' && doc.history[0].by === 'مدير', '«جددت»: الانتهاء صار 2027-12-01 والسجل يحفظ من/إلى ومن جدّد', doc);
  const sm = (await C('t-owner', 'GET', '/api/showrooms')).data.showrooms.find((s) => s.id === small);
  ok(sm.name === 'معرض الملز' && sm.address === 'الرياض — الملز' && sm.notes === 'قرب الإشارة', 'بيانات المعرض محفوظة');
  // وثائق الموظفين: مجموعة لكل مستخدم (بلا تكرار)، ووثيقة بأيام تنبيه خاصة
  const g1 = await C('t-owner', 'POST', '/api/showrooms', { name: 'موظف', kind: 'staff', userId: 'u-st' });
  const g2 = await C('t-owner', 'POST', '/api/showrooms', { name: 'موظف', kind: 'staff', userId: 'u-st' });
  ok(g1.status === 200 && g2.data.id === g1.data.id && (await C('t-owner', 'POST', '/api/showrooms', { name: 'x', kind: 'staff', userId: 'nobody' })).status === 400, 'وثائق الموظف: مجموعة واحدة لكل مستخدم موجود');
  const iq = await C('t-owner', 'POST', `/api/showrooms/${g1.data.id}/docs`, { type: 'iqama', label: 'الهوية / الإقامة', number: '2412345678', expiry: '2027-03-01', alertDays: 60 });
  const g = (await C('t-owner', 'GET', '/api/showrooms')).data.showrooms.find((s) => s.id === g1.data.id);
  ok(iq.status === 200 && g.kind === 'staff' && g.userId === 'u-st' && g.docs[0].alertDays === 60, 'إقامة الموظف برقمها وتنبيه قبل 60 يوماً', g);
  ok((await C('t-owner', 'POST', `/api/showrooms/${g1.data.id}/docs`, { label: 'x', alertDays: 999 })).status === 400, 'أيام التنبيه خارج 1–365 مرفوضة');
  ok((await C('t-owner', 'DELETE', `/api/showrooms/${small}/docs/${d1.data.id}`)).status === 200 && (await C('t-owner', 'GET', '/api/showrooms')).data.showrooms.find((s) => s.id === small).docs.length === 0, 'حذف الوثيقة');
}

console.log(`\n=== showrooms: PASS=${pass}  FAIL=${fail} ===`);
process.exit(fail ? 1 : 0);
