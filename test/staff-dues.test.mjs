/* مستحقات الموظفين (أتعاب ومشاوير تُسجَّل ثم تُصرف) على الخادم الحقيقي وSQLite مؤقتة: الصلاحيات والرؤية،
   الصرف ينشئ مصروفاً لكل طلب باسم من صرف، منع التكرار، وإلغاء الصرف. الاستخدام: node test/staff-dues.test.mjs */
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
  env.DB.exec("INSERT INTO orders (id, number, status, customer_name, created_by, created_at, data, updated_at) VALUES ('o1',1150,'new','عميل','u-own','2026-12-01','{}','2026-12-01')");
  const add = (tok, b) => call(env, 'POST', '/api/dues', tok, b);
  // 1) الإدارة تسجّل مستحقات للمندوب (أحدها مرتبط بطلب)
  const a1 = await add('t-owner', { user_id: 'u-mb', amount: 50, note: 'مشوار توصيل', due_date: '2026-12-10', order_id: 'o1' });
  const a2 = await add('t-owner', { user_id: 'u-mb', amount: 30, note: 'مشوار شراء قماش', due_date: '2026-12-11' });
  const a3 = await add('t-owner', { user_id: 'u-mb', amount: 20.5, note: 'مشوار ثاني للطلب', due_date: '2026-12-12', order_id: 'o1' });
  ok(a1.status === 200 && a2.status === 200 && a3.status === 200, 'الإدارة تسجّل مستحقات للمندوب', [a1.data, a2.data]);
  ok((await add('t-owner', { user_id: 'u-mb', amount: 0, note: 'x' })).status === 400 && (await add('t-owner', { user_id: 'u-mb', amount: 10, note: '' })).status === 400 && (await add('t-owner', { user_id: 'nobody', amount: 10, note: 'x' })).status === 400,
    'تحقق: مبلغ صفر أو بيان فارغ أو موظف غير موجود مرفوض');
  ok((await add('t-st', { user_id: 'u-st', amount: 10, note: 'لنفسي' })).status === 403, 'الموظف لا يسجّل مستحقاً (حتى لنفسه)');
  // 2) الرؤية: المندوب يرى مستحقاته فقط، وموظف آخر لا يراها، والإدارة ترى الكل
  const mb = await call(env, 'GET', '/api/dues', 't-mb'), st = await call(env, 'GET', '/api/dues', 't-st'), ow = await call(env, 'GET', '/api/dues', 't-owner');
  ok(mb.data.dues.length === 3 && mb.data.dues.every((d) => d.user_id === 'u-mb' && !d.can_edit) && st.data.dues.length === 0 && ow.data.dues.length === 3, 'الرؤية: المندوب يرى مستحقاته للاطلاع، وغيره لا يراها', { mb: mb.data.dues.length, st: st.data.dues.length });
  ok(ow.data.dues.find((d) => d.id === a1.data.id).order_number === 1150 && ow.data.dues.every((d) => d.status === 'due'), 'المستحق يحمل رقم الطلب وحالته «غير مصروف»');
  const exp0 = rows(env, 'SELECT * FROM expenses').length;
  ok(exp0 === 0, 'غير المصروف لا يُحسب مصروفاً');
  // تكلفة الطلب: المستحقان المرتبطان بالطلب (50 + 20.5) في بياناته فوراً، وتدخل حساب التكلفة في الخادم
  const od = () => JSON.parse(one(env, "SELECT data FROM orders WHERE id = 'o1'").data);
  ok(Array.isArray(od().staffDues) && od().staffDues.length === 2 && od().staffDues.reduce((s, x) => s + x.amount, 0) === 70.5 && od().staffDues.every((x) => x.paid === false && x.userName === 'مندوب')
    && Math.abs(mod.computeOrderCost ? mod.computeOrderCost(od()) - 70.5 : 0) < 0.01, 'تكلفة الطلب #1150: المستحقان المرتبطان (70.5) فيه فوراً قبل الصرف', od().staffDues);
  // العميل لا يغيّر أتعاب الطلب: ما يرسله يُستبدل بالمخزّن
  const sv = od(); sv.staffDues = [{ id: 'x', amount: 1, note: 'مزوّر' }]; sv._base = sv.updatedAt;
  await call(env, 'POST', '/api/sync', 't-owner', { orders: { upsert: [sv], delete: [] } });
  ok(od().staffDues.length === 2 && od().staffDues.every((x) => x.note !== 'مزوّر'), 'حفظ الطلب من الواجهة لا يغيّر أتعاب الموظفين فيه (الخادم يكتبها وحده)');
  // 3) الصرف: مصروف لكل طلب (وواحد بلا طلب) باسم من صرف، وتُعلَّم مصروفة
  const p = await call(env, 'POST', '/api/dues/pay', 't-owner', { ids: [a1.data.id, a2.data.id, a3.data.id], pay_date: '2026-12-14' });
  const ex = rows(env, 'SELECT * FROM expenses ORDER BY amount DESC');
  ok(p.status === 200 && p.data.total === 100.5 && ex.length === 2 && ex[0].order_id === 'o1' && ex[0].amount === 70.5 && ex[1].order_id === null && ex[1].amount === 30
    && ex.every((e) => e.created_by === 'u-own' && e.category === 'أتعاب ومشاوير' && e.expense_date === '2026-12-14' && /أتعاب — مندوب/.test(e.name)), 'الصرف: مصروفان (70.5 للطلب #1150 و30 بلا طلب) باسم من صرف وبتصنيف «أتعاب ومشاوير»', ex.map((e) => [e.name, e.amount, e.order_id]));
  const d1 = one(env, 'SELECT * FROM staff_dues WHERE id = ?', a1.data.id);
  ok(d1.status === 'paid' && d1.paid_at === '2026-12-14' && d1.paid_by === 'u-own' && d1.expense_id === ex[0].id, 'المستحق صار مصروفاً بتاريخ الصرف ومن صرف والمصروف المرتبط');
  // 4) منع التكرار والخلط وتعديل المصروف
  ok((await call(env, 'POST', '/api/dues/pay', 't-owner', { ids: [a2.data.id] })).status === 409, 'لا يُصرف المستحق مرتين');
  const b1 = await add('t-owner', { user_id: 'u-mb', amount: 10, note: 'م1' }), b2 = await add('t-owner', { user_id: 'u-st', amount: 10, note: 'م2' });
  ok((await call(env, 'POST', '/api/dues/pay', 't-owner', { ids: [b1.data.id, b2.data.id] })).status === 400, 'لا يُخلط موظفان في صرف واحد');
  ok(od().staffDues.every((x) => x.paid === true) && od().staffDues.reduce((s, x) => s + x.amount, 0) === 70.5, 'بعد الصرف: تكلفة الطلب كما هي (70.5) والمستحقات «صُرفت» فيه — بلا تكرار');
  // تعديل مستحق مصروف: مصروف صرفه وتكلفة الطلب يتبعانه
  ok((await call(env, 'PUT', '/api/dues/' + a1.data.id, 't-owner', { amount: 60 })).status === 200 && one(env, 'SELECT amount FROM expenses WHERE id = ?', ex[0].id).amount === 80.5
    && od().staffDues.reduce((s, x) => s + x.amount, 0) === 80.5, 'تعديل مستحق مصروف (50←60): مصروف الصرف 80.5 وتكلفة الطلب 80.5');
  ok((await call(env, 'PUT', '/api/dues/' + a1.data.id, 't-owner', { order_id: null })).status === 400, 'المستحق المصروف لا يُنقل لطلب آخر قبل إلغاء صرفه');
  ok((await call(env, 'POST', '/api/dues/pay', 't-st', { ids: [b2.data.id] })).status === 403, 'الموظف لا يصرف');
  // 5) تعديل وحذف غير المصروف
  ok((await call(env, 'PUT', '/api/dues/' + b1.data.id, 't-owner', { amount: 15, note: 'م1 معدّل' })).status === 200 && one(env, 'SELECT amount FROM staff_dues WHERE id = ?', b1.data.id).amount === 15, 'تعديل مستحق غير مصروف');
  ok((await call(env, 'DELETE', '/api/dues/' + b2.data.id, 't-owner')).status === 200 && !one(env, 'SELECT 1 AS x FROM staff_dues WHERE id = ?', b2.data.id), 'حذف مستحق غير مصروف');
  // حذف مستحق مصروف: يُنقص مصروف صرفه وتكلفة الطلب
  ok((await call(env, 'DELETE', '/api/dues/' + a3.data.id, 't-owner')).status === 200 && one(env, 'SELECT amount FROM expenses WHERE id = ?', ex[0].id).amount === 60
    && od().staffDues.length === 1 && od().staffDues[0].amount === 60, 'حذف مستحق مصروف (20.5): مصروف الصرف 60 وتكلفة الطلب 60');
  // 6) حذف المصروف من صفحة المصروفات يعيد مستحقاته غير مصروفة
  await call(env, 'DELETE', '/api/expenses/' + ex[1].id, 't-owner');
  ok(one(env, 'SELECT status FROM staff_dues WHERE id = ?', a2.data.id).status === 'due', 'حذف مصروف الصرف مباشرة: يعود المستحق «غير مصروف»');
  // 7) إلغاء الصرف: يحذف المصروف ويعيد المستحقات
  ok((await call(env, 'POST', '/api/dues/unpay', 't-st', { expense_id: ex[0].id })).status === 403, 'الموظف لا يلغي صرفاً');
  const u = await call(env, 'POST', '/api/dues/unpay', 't-owner', { expense_id: ex[0].id });
  ok(u.status === 200 && u.data.restored === 1 && !one(env, 'SELECT 1 AS x FROM expenses WHERE id = ?', ex[0].id) && one(env, 'SELECT status FROM staff_dues WHERE id = ?', a1.data.id).status === 'due' && od().staffDues[0].paid === false, 'إلغاء الصرف: يُحذف المصروف ويعود المستحق غير مصروف (والطلب يعرضه كذلك)', u.data);
  // حذف مستحق غير مصروف مرتبط: يخرج من تكلفة الطلب
  await call(env, 'DELETE', '/api/dues/' + a1.data.id, 't-owner');
  ok(od().staffDues === undefined, 'حذف آخر مستحق للطلب: لا أتعاب في تكلفته');
}

console.log(`\n=== staff-dues: PASS=${pass}  FAIL=${fail} ===`);
process.exit(fail ? 1 : 0);
