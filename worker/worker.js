/* ======================================================================
   أصالة نجد | نظام إدارة طلبات المجالس — الخادم (Cloudflare Worker + D1)
   - يُلصق كاملاً في محرر الـ Worker في لوحة Cloudflare
   - يحتاج ربط قاعدة D1 باسم المتغيّر: DB   (Settings > Bindings > D1 database)
   - متغيّرات اختيارية: ALLOWED_ORIGIN (نطاق الواجهة بدل *)، PBKDF2_ITER (افتراضي 100000)
    المسارات:
      GET  /customer-design      بوابة العميل (واجهة مستقلة بلا دخول)
      GET  /api/app-update       بيانات تحديث التطبيق (عام: بلا دخول وبلا قاعدة)
      POST /api/portal/session   جلسة تصميم للعميل (عام، برقم عشوائي آمن)
      GET  /api/portal/settings  بيانات المحل التسويقية (عام، بلا أسرار)
      GET  /api/portal/catalog   الأصناف العامة (عام، بلا أسعار)
      GET  /api/portal/design    تصميم العميل (بتوكن الجلسة فقط)
      POST /api/portal/save      حفظ التصميم (بتوكن الجلسة فقط)
      POST /api/portal/finish    إنهاء ومنح رقم عام (بتوكن الجلسة فقط)
      POST /api/portal/contact   طلب التواصل (بتوكن الجلسة فقط)
      GET  /api/portal/view/:no  عرض عام للتصميم برقمه (قراءة فقط، بلا توكن)
      GET  /api/designs          (موظف) قائمة تصاميم العملاء
      GET  /api/designs/:id      (موظف) فتح تصميم
      PUT  /api/designs/:id      (موظف) مراجعة/تعديل
      POST /api/designs/:id/convert  (موظف) تحويل إلى طلب
      POST /api/login            {username, password}  -> {ok, token, user}
      POST /api/logout
     GET  /api/me
     GET  /api/bootstrap        كل البيانات (settings, items, orders, activity*, users*)  * للمدير
     POST /api/sync             {items:{upsert,delete}, orders:{upsert,delete}, activity:{upsert,delete,clear}, settings}
                                -> {ok, numbers:{orderId: رقم}}  أرقام الطلبات الجديدة تُمنح هنا
     POST /api/next-order-no    -> {number}
     POST /api/sync-order-seq   (مدير) بعد الاستيراد
     GET  /api/users            (مدير)
     POST /api/users            (مدير) {id?, name, username, password?, role, active}
     DELETE /api/users/:id      (مدير)
     GET/POST/PUT/DELETE /api/wa/…  إشعارات واتساب اليدوية (wa.me) — notifications.whatsapp.view|manage|send
   ====================================================================== */

const SESSION_DAYS = 30;

/* ------------------------------ Permission Manager (Phase 2: constants + resolver) ------------------------------ */
// الصلاحيات المعتمدة في النظام — المرجع الوحيد لأسماء الصلاحيات.
const PERMISSIONS = Object.freeze({
  'orders.view_own': true,
  'orders.view_all': true,
  'orders.create': true,
  'orders.edit_own': true,
  'orders.edit_all': true,
  'orders.delete_own': true,
  'orders.delete_all': true,
  'costs.view_own': true,
  'costs.view_all': true,
  'costs.add_own': true,
  'costs.add_all': true,
  'costs.edit_own': true,
  'costs.edit_all': true,
  'costs.delete_own': true,
  'costs.delete_all': true,
  'profit.view_own': true,
  'profit.view_all': true,
  'commission.view_own': true,
  'commission.view_all': true,
  'reports.view_own': true,
  'reports.view_all': true,
  'expenses.view_own': true,
  'expenses.view_all': true,
  'expenses.add_own': true,
  'expenses.add_all': true,
  'expenses.edit_own': true,
  'expenses.edit_all': true,
  'expenses.delete_own': true,
  'expenses.delete_all': true,
  'payments.add': true,
  'payments.edit': true,
  'payments.delete': true,
  'reports.export': true,
  'items.manage': true,
  'designs.view': true,
  'designs.edit': true,
  'designs.convert': true,
  'designs.delete': true,
  // إشعارات واتساب اليدوية: العرض والإدارة والإرسال صلاحيات مستقلة (لا تمنح أي صلاحية إدارية)
  'notifications.whatsapp.view': true,
  'notifications.whatsapp.manage': true,
  'notifications.whatsapp.send': true,
  'users.view': true,
  'users.create': true,
  'users.edit': true,
  'users.disable': true,
  'permissions.manage': true,
  'settings.manage': true,
  'admin.core': true,
});

/* الإدارة الكاملة لمالك النظام وحده (لا لدور «مدير»):
   - المالك مستخدم واحد ثابت: معرّفه في متغير Cloudflare ‏OWNER_USER_ID (لا في القاعدة ولا في
     الدور)، فلا يغيّره API ولا مدير ولا مزامنة — تغييره يتطلب حساب Cloudflare نفسه.
     غير مضبوط/غير صالح = لا مالك (فشل مُغلق: لا أحد يملك الصلاحيات المحمية).
   - admin.core للمالك وحده ولا تُمنح لأحد.
   - البقية تُمنح من المالك لمدير عادي فقط (لا لموظف أو مندوب)، ويُعتدّ بالمنح فقط إن سجّله
     المالك نفسه (updated_by = المالك) — صف مزوَّر أو قديم لا يعطي شيئاً.
   users.* هنا لأن تعديل المستخدمين يغيّر الأدوار — منحها بلا قيد = ترقية النفس أو الغير. */
const ADMIN_ONLY_PERMISSIONS = Object.freeze(['admin.core', 'permissions.manage', 'users.create', 'users.edit', 'users.disable', 'settings.manage']);

/** معرّف المالك من البيئة فقط (نص مقصوص)، أو null */
function ownerIdOf(env) {
  const v = env && env.OWNER_USER_ID != null ? String(env.OWNER_USER_ID).trim() : '';
  return v || null;
}

// الدور يحدد صلاحياته الافتراضية؛ أي دور أو صلاحية غير معروفة => مرفوضة افتراضياً (default deny).
// الافتراضيات تطابق ما يتيحه التطبيق فعلاً للدور — لا تُمنح شاشة أو عملية جديدة تلقائياً،
// والمدير يضيف ما يريده لكل مستخدم من نافذة صلاحياته. المدير العادي: كل التشغيلي بلا الإدارة
// الكاملة؛ المالك: كل شيء (يُحسم في hasPerm بهويته لا بهذه القائمة).
const ROLE_PERMISSIONS = Object.freeze({
  admin: new Set(Object.keys(PERMISSIONS).filter((p) => !ADMIN_ONLY_PERMISSIONS.includes(p))),
  staff: new Set([
    'orders.view_own', 'orders.create', 'orders.edit_own',
    'costs.view_own', 'costs.add_own', 'costs.edit_own',
    'profit.view_own',
    'payments.add',
    'designs.view',
    // المصروفات والعهدة متاحة للجميع افتراضياً (مصروفاته هو فقط) — وتُسحب لأي مستخدم من نافذة صلاحياته
    'expenses.view_own', 'expenses.add_own', 'expenses.edit_own', 'expenses.delete_own',
  ]),
  mandoub: new Set([
    'orders.view_own', 'orders.create', 'orders.edit_own',
    'costs.view_own', 'costs.add_own', 'costs.edit_own',
    'commission.view_own',
    'payments.add',
    'expenses.view_own', 'expenses.add_own', 'expenses.edit_own', 'expenses.delete_own',
  ]),
});
// hasPerm: defaults + overrides; fail-closed on load failure.
function hasPerm(user, permission, overrides = null) {
  if (!user || typeof user !== "object") return false;
  if (typeof permission !== "string" || !Object.prototype.hasOwnProperty.call(PERMISSIONS, permission)) return false;
  const defaults = ROLE_PERMISSIONS[user.role];
  if (!defaults) return false;
  const active = (user.active === true || user.active === 1);
  if (!active) return false;

  let source = null;
  let grantedBy = null;
  let loadFailed = false;
  const holder = (overrides && typeof overrides === "object") ? overrides
    : (user.permissions && typeof user.permissions === "object") ? user.permissions : null;
  if (holder) {
    if (Object.prototype.hasOwnProperty.call(holder, "ok") && Object.prototype.hasOwnProperty.call(holder, "overrides")) {
      if (holder.ok !== true) loadFailed = true;
      source = (holder.overrides && typeof holder.overrides === "object") ? holder.overrides : {};
      grantedBy = (holder.grantedBy && typeof holder.grantedBy === "object") ? holder.grantedBy : null;
    } else {
      source = holder;
    }
  }

  if (loadFailed) return false;

  // المالك: كل الصلاحيات (هويته ثابتة من البيئة، ولا تقيّده تجاوزات قابلة للكتابة)
  const isOwner = user.isOwner === true && user.role === "admin";
  if (isOwner) return true;
  // admin.core للمالك وحده — لا تُمنح بأي تجاوز
  if (permission === "admin.core") return false;
  // بقية الإدارة الكاملة: لغير المدير ممنوعة دائماً؛ وللمدير العادي فقط بمنح صريح سجّله المالك
  if (ADMIN_ONLY_PERMISSIONS.includes(permission)) {
    if (user.role !== "admin" || !source || !user.ownerId) return false;
    const v = source[permission];
    const granted = v === true || v === 1 || v === "1" || v === "true";
    return granted && !!grantedBy && grantedBy[permission] === String(user.ownerId);
  }

  if (source && Object.prototype.hasOwnProperty.call(source, permission)) {
    const v = source[permission];
    if (v === false || v === 0 || v === "0" || v === "false") return false;
    if (v === true || v === 1 || v === "1" || v === "true") return true;
  }

  return defaults.has(permission);
}

function effectivePermissions(user, overrides = null) {
  const out = new Set();
  if (!user || typeof user !== "object") return out;
  // hasPerm يفسّر بنية التجاوزات (ومعها من سجّل كل منح) ويطبّق فشل التحميل المُغلق
  for (const p of Object.keys(PERMISSIONS)) {
    if (hasPerm(user, p, overrides)) out.add(p);
  }
  return out;
}

async function loadUserPermissions(env, userId) {
  if (!env || !env.DB || !userId) return { ok: false, overrides: {} };
  try {
    const r = await env.DB.prepare("SELECT permission, value, updated_by FROM user_permissions WHERE user_id = ?").bind(userId).all();
    const out = {};
    const grantedBy = {}; // من سجّل كل تجاوز — منح الإدارة الكاملة لا يُعتدّ به إلا من المالك
    for (const row of (r && r.results) || []) {
      if (Object.prototype.hasOwnProperty.call(PERMISSIONS, row.permission)) {
        out[row.permission] = (row.value === 1 || row.value === true);
        grantedBy[row.permission] = row.updated_by == null ? null : String(row.updated_by);
      }
    }
    return { ok: true, overrides: out, grantedBy };
  } catch (e) {
    return { ok: false, overrides: {} };
  }
}

// D2: central ownership check (ownership only; permissions are checked separately).
async function verifyOrderOwnership(env, user, orderId) {
  if (!user || typeof user !== "object" || typeof user.id !== "string" || user.id === "") {
    return { allowed: false, reason: "invalid_user", ownerId: null };
  }
  if (typeof orderId !== "string" || orderId === "") {
    return { allowed: false, reason: "invalid_order_id", ownerId: null };
  }
  if (!env || !env.DB || typeof env.DB.prepare !== "function") {
    return { allowed: false, reason: "db_error", ownerId: null };
  }
  try {
    const row = await env.DB.prepare("SELECT created_by FROM orders WHERE id = ?").bind(orderId).first();
    if (!row) return { allowed: false, reason: "not_found", ownerId: null };
    const ownerId = row.created_by;
    if (typeof ownerId !== "string" || ownerId === "") {
      return { allowed: false, reason: "invalid_owner", ownerId: null };
    }
    if (ownerId !== user.id) {
      return { allowed: false, reason: "not_owned", ownerId };
    }
    return { allowed: true, reason: "owned", ownerId };
  } catch (e) {
    return { allowed: false, reason: "db_error", ownerId: null };
  }
}

const PROTECTED_ADMIN_PERMISSIONS = Object.freeze(["admin.core"]);

export { PERMISSIONS, ROLE_PERMISSIONS, hasPerm, effectivePermissions, loadUserPermissions, verifyOrderOwnership, PROTECTED_ADMIN_PERMISSIONS, ADMIN_ONLY_PERMISSIONS, ownerIdOf };
export { visitSource };
export { computeOrderCost };
export { waNormalizePhone, waLink, waRender, waCleanText, waDupErr, WA_DEFAULT_TEMPLATES, WA_TYPES, WA_MAX_RECIPIENTS };

// ملفات الواجهة المضمّنة (يملؤها build-worker.ps1 عند بناء النسخة المنشورة)
const ASSETS = null; /* __ASSETS__ */

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

let seeded = false;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    // فحص تحديث التطبيق: عام تماماً — بلا جلسة، وبلا قاعدة D1 (لا قراءة ولا كتابة
    // لأي بيانات، ولا تهيئة)، فيعمل قبل الدخول ولا يتعطل بغياب الربط.
    if (request.method === 'GET' && url.pathname.replace(/\/+$/, '') === '/api/app-update') {
      return json({ ok: true, update: appUpdateMeta(env) }, 200, cors);
    }
    // ملف التحديث نفسه عبر الخادم: الإصدار الحالي فقط (ليس وكيلاً لأي رابط)، بلا تحويل 302 إلى نطاق آخر،
    // وبطوله (Content-Length) فيظهر تقدّم التنزيل — كان التنزيل من GitHub مباشرة يعلق على بعض الشبكات
    if (request.method === 'GET' && /^\/api\/app-apk(\/[^/]*)?$/.test(url.pathname)) {
      return appApk(env, url, cors);
    }
    // بوابة العميل: مسار مستقل يقدّم portal.html (جاهز لنطاق فرعي لاحقاً دون إعادة بناء)
    if (url.pathname === '/customer-design' || url.pathname.startsWith('/customer-design/')) {
      await recordVisit(env, request, 'customer');
      await recordAnalytics(env, request, 'design_visit');
      await recordAnalytics(env, request, 'visit_src', visitSource(url.searchParams.get('src')));
      if (ASSETS) return serveAsset('/portal.html');
      return json({ ok: true, service: 'majlis-portal' }, 200, cors);
    }
    /* الرابط التجريبي القديم «التصميم الموسّع» أُلغي: من يفتحه يُحوَّل إلى بوابة العميل المعتمدة
       (وتُحسب زيارته هناك فقط كزيارة لبوابة العميل). */
    if (url.pathname === '/customer-design-expanded' || url.pathname.startsWith('/customer-design-expanded/')) {
      return Response.redirect(url.origin + '/customer-design' + url.search, 302);
    }
    /* الملف التعريفي PDF: محفوظ في المستودع (profile/asalh-najd-profile.pdf) ويُخدَم من jsDelivr
       مثبَّتاً على وسم الإصدار المنشور — لا يُضمَّن في الـ Worker حتى لا يكبر حجمه. الصفحة نفسها /profile من ASSETS. */
    if (url.pathname === '/profile.pdf') {
      // CORS على التحويل نفسه: التطبيق يجلب الملف ليرسله بواتساب (ملف عام بلا بيانات خاصة)
      return new Response(null, { status: 302, headers: { Location: PROFILE_PDF_BASE + 'v' + UPDATE_FALLBACK_VERSION + '/profile/asalh-najd-profile.pdf', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
    }
    // الفيديو التعريفي (5.5MB): من المستودع عبر jsDelivr مثبَّتاً على وسم الإصدار، مثل ملف PDF
    if (url.pathname === '/video.mp4') {
      return Response.redirect(PROFILE_PDF_BASE + 'v' + UPDATE_FALLBACK_VERSION + '/marketing/video/asalh-najd-promo.mp4', 302);
    }
    if (!url.pathname.startsWith('/api/')) {
      if (ASSETS) return serveAsset(url.pathname);
      return json({ ok: true, service: 'majlis-api', hint: 'ضع هذا الرابط في config.js (apiUrl)' }, 200, cors);
    }
    try {
      if (!env.DB) throw new HttpError(500, 'قاعدة D1 غير مربوطة: أضف Binding باسم DB في إعدادات الـ Worker');
      await ensureSeed(env);
      await commRefreshOnce(env);
      const result = await route(request, env, url);
      return json(result, 200, cors);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json({ error: e.message || 'خطأ في الخادم' }, status, cors);
    }
  },
};

/* ------------------------------ التوجيه ------------------------------ */
async function route(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;
  const body = (method === 'POST' || method === 'PUT') ? await request.json().catch(() => ({})) : {};

  if (path === '/api/login' && method === 'POST') return login(env, body, request);
  // استرداد حساب المالك: مغلق ما لم يضبط صاحب حساب Cloudflare سراً مؤقتاً (انظر ownerRecover)
  if (path === '/api/owner/recover' && method === 'POST') return ownerRecover(env, body, request);
  // استيراد فواتير المشتريات بمفتاح مؤقت (Secret في Cloudflare) — مغلق (404) بلا المفتاح؛ انظر purchasesImportByKey
  if (path === '/api/purchases/import-key' && method === 'POST') return purchasesImportByKey(env, body, request);
  if (path === '/api/purchases/matches-key' && method === 'GET') { await checkImportKey(env, request); return purchaseMatches(env); }
  // قراءة بيانات التقارير بمفتاح مؤقت (يُضبط ثم يُحذف فوراً؛ بدونه 404): الطلبات والأصناف والإعدادات وأسماء المستخدمين — بلا كلمات مرور ولا جلسات
  if (path === '/api/report-data-key' && method === 'GET') { await checkImportKey(env, request); return reportDataByKey(env); }
  if (path === '/api/comm-refresh-key' && method === 'POST') { await checkImportKey(env, request); const report = []; const n = await refreshUnpaidCommRates(env, null, null, report); return { ok: true, updated: n, report }; }

  // بوابة العميل (عامة): كل مسار يتحقق من customer token ولا يرى إلا صفّه
  if (path === '/api/portal/session' && method === 'POST') return portalSession(env, request, body);
  if (path === '/api/portal/settings' && method === 'GET') return portalSettings(env);
  if (path === '/api/portal/catalog' && method === 'GET') return portalCatalog(env);
  if (path === '/api/portal/design' && method === 'GET') return portalGet(env, request);
  if (path === '/api/portal/save' && method === 'POST') return portalSave(env, request, body);
  if (path === '/api/portal/finish' && method === 'POST') return portalFinish(env, request, body);
  if (path === '/api/portal/contact' && method === 'POST') return portalContact(env, request, body);
  const mView = path.match(/^\/api\/portal\/view\/([A-Za-z0-9-]+)$/);
  if (mView && method === 'GET') return portalView(env, mView[1], request);
  if (path === '/api/portal/ai-design' && method === 'POST') return portalAiDesign(env, request, body);

  /* تسجيل حدث تحليلات مجمّع — عام عمداً لأن بوابة العميل تعمل بلا جلسة مستخدم،
     لكنه محصور جداً: قائمة أسماء بيضاء معرَّفة في السجل + بُعد نصّي مقصوص،
     ولا يُخزَّن معه أي مُعرّف (لا اسم ولا جوال ولا عنوان IP ولا بصمة جهاز).
     كل ما عدا ذلك يُرفض بصمت حتى لا يتحوّل النقطة إلى مخزن عشوائي. */
  if (path === '/api/analytics/event' && method === 'POST') return analyticsEvent(env, request, body);

  const token = tokenOf(request);
  const user = await currentUser(env, token);
  if (path === '/api/me' && method === 'GET') return { user: user ? publicUser(user) : null };
  if (!user) throw new HttpError(401, 'غير مسجّل الدخول أو انتهت الجلسة');

  // فرض تغيير كلمة المرور المؤقتة قبل أي طلب آخر (يبقى تغييرها وتسجيل الخروج فقط)
  if (user.must_change_password === 1 && path !== '/api/logout' && path !== '/api/change-password') {
    throw new HttpError(403, 'يجب تغيير كلمة المرور أولاً قبل المتابعة');
  }

  if (path === '/api/change-password' && method === 'POST') return changePassword(env, user, token, body);
  if (path === '/api/logout' && method === 'POST') {
    await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
    return { ok: true };
  }
  if (path === '/api/bootstrap' && method === 'GET') { await recordStaffVisit(env, user); return bootstrap(env, user); }
  if (path === '/api/sync' && method === 'POST') return sync(env, user, body);
  if (path === '/api/next-order-no' && method === 'POST') { requirePerm(user, 'orders.create'); const r = await env.DB.prepare("UPDATE counters SET value = value + 1 WHERE key = 'order_no' RETURNING value").first();
    return { number: r ? r.value : null };
  }
  if (path === '/api/sync-order-seq' && method === 'POST') { requireAdmin(user); const m = await env.DB.prepare('SELECT COALESCE(MAX(number), 1000) AS m FROM orders').first();
    await env.DB.prepare("UPDATE counters SET value = ? WHERE key = 'order_no'").bind(Math.max(Number(m.m) || 1000, 1000)).run();
    return { ok: true };
  }
  if (path === '/api/users' && method === 'GET') { requirePerm(user, 'users.view'); return { users: await listUsers(env, user) }; }
  if (path === '/api/users' && method === 'POST') { if (body && body.id) requirePerm(user, 'users.edit'); else requirePerm(user, 'users.create'); return saveUser(env, user, body, token); }
  const mPw = path.match(/^\/api\/users\/([^/]+)\/password$/);
  if (mPw && method === 'GET') return viewUserPassword(env, user, decodeURIComponent(mPw[1]));
  // --- صلاحيات المستخدم التفصيلية (مدير بصلاحيات permissions.manage) ---
  const mPerms = path.match(/^\/api\/users\/([^/]+)\/permissions$/);
  if (mPerms && method === 'GET') return getUserPermissions(env, user, decodeURIComponent(mPerms[1]));
  if (mPerms && method === 'POST') return saveUserPermissions(env, user, decodeURIComponent(mPerms[1]), body);
  if (mPerms && method === 'DELETE') return resetUserPermissions(env, user, decodeURIComponent(mPerms[1]), body);
  // زيارات الرابط ولوحة التحليل: للمدير فقط (بيانات التتبع لا تُعرض لغيره)
  if (path === '/api/link-visits' && method === 'GET') { requireAdmin(user); return linkVisits(env); }
  // لوحة تحليلات المالك: للمدير فقط على مستوى الخادم — الموظف والمندوب يُرفضان (403)
  if (path === '/api/owner-analytics' && method === 'GET') { requireAdmin(user); return ownerAnalytics(env, new URL(request.url).searchParams); }
  const mUser = path.match(/^\/api\/users\/([^/]+)$/);
  if (mUser && method === 'DELETE') { requirePerm(user, 'users.disable'); return deleteUser(env, user, decodeURIComponent(mUser[1])); }

  // تصاميم العملاء (بلا كشف للتوكن أبداً): العرض منفصل عن التعديل والتحويل والحذف
  if (path === '/api/designs' && method === 'GET') { requirePerm(user, 'designs.view'); return { designs: await listDesigns(env) }; }
  // حذف جملة: ids مصفوفة معرّفات. التحقق من الشكل والحدّ قبل التنفيذ.
  if (path === '/api/designs/bulk-delete' && method === 'POST') { requirePerm(user, 'designs.delete'); return bulkDeleteDesigns(env, body, user); }
  const mConv = path.match(/^\/api\/designs\/([^/]+)\/convert$/);
  if (mConv && method === 'POST') { requirePerm(user, 'designs.convert'); return convertDesign(env, decodeURIComponent(mConv[1]), user); }
  const mDes = path.match(/^\/api\/designs\/([^/]+)$/);
  if (mDes && method === 'GET') { requirePerm(user, 'designs.view'); return { design: await getDesign(env, decodeURIComponent(mDes[1])) }; }
  if (mDes && (method === 'PUT' || method === 'POST')) { requirePerm(user, 'designs.edit'); return updateDesign(env, decodeURIComponent(mDes[1]), body); }
  if (mDes && method === 'DELETE') { requirePerm(user, 'designs.delete'); return deleteDesign(env, decodeURIComponent(mDes[1]), user); }

  // --- المصروفات: ‎_own لمصروفاتك، ‎_all لمصروفات الجميع (الفحص الدقيق للملكية داخل كل دالة) ---
  if (path === '/api/expenses' && method === 'GET') { requireAnyPerm(user, ['expenses.view_own', 'expenses.view_all']); return listExpenses(env, user, new URL(request.url).searchParams); }
  if (path === '/api/expenses' && method === 'POST') { requireAnyPerm(user, ['expenses.add_own', 'expenses.add_all']); return saveExpense(env, user, body); }
  const mExp = path.match(/^\/api\/expenses\/([^/]+)$/);
  if (mExp && method === 'PUT') { requireAnyPerm(user, ['expenses.edit_own', 'expenses.edit_all']); return updateExpense(env, user, decodeURIComponent(mExp[1]), body); }
  if (mExp && method === 'DELETE') { requireAnyPerm(user, ['expenses.delete_own', 'expenses.delete_all']); return deleteExpense(env, user, decodeURIComponent(mExp[1])); }
  if (path === '/api/purchases' && method === 'GET') { requirePerm(user, 'costs.view_all'); return listPurchases(env, user); }
  if (path === '/api/purchases/import' && method === 'POST') { requirePerm(user, 'costs.view_all'); return importPurchases(env, user, body); }
  if (path === '/api/purchases/matches' && method === 'GET') { requirePerm(user, 'costs.view_all'); return purchaseMatches(env); }
  const mPur = path.match(/^\/api\/purchases\/([^/]+)$/);
  if (mPur && method === 'PUT') { requirePerm(user, 'costs.view_all'); return updatePurchase(env, user, decodeURIComponent(mPur[1]), body); }
  if (mPur && method === 'DELETE') { requirePerm(user, 'costs.view_all'); return deletePurchase(env, user, decodeURIComponent(mPur[1])); }
  if (path === '/api/custody' && method === 'GET') { requireAnyPerm(user, ['expenses.view_own', 'expenses.view_all']); return listCustody(env, user); }
  if (path === '/api/custody' && method === 'POST') { requireAnyPerm(user, ['expenses.add_own', 'expenses.add_all']); return saveCustody(env, user, body); }
  const mCus = path.match(/^\/api\/custody\/([^/]+)$/);
  if (mCus && method === 'PUT') { requireAnyPerm(user, ['expenses.edit_own', 'expenses.edit_all']); return updateCustody(env, user, decodeURIComponent(mCus[1]), body); }
  if (mCus && method === 'DELETE') { requireAnyPerm(user, ['expenses.delete_own', 'expenses.delete_all']); return deleteCustody(env, user, decodeURIComponent(mCus[1])); }
  // --- المعارض ووثائقها (للمديرين فقط) ---
  if (path === '/api/showrooms' || path.startsWith('/api/showrooms/')) {
    requireManager(user);
    if (path === '/api/showrooms' && method === 'GET') return listShowrooms(env);
    if (path === '/api/showrooms' && method === 'POST') return saveShowroom(env, user, null, body);
    const mDoc = path.match(/^\/api\/showrooms\/([^/]+)\/docs(?:\/([^/]+))?(\/renew)?$/);
    if (mDoc) {
      const sid = decodeURIComponent(mDoc[1]), did = mDoc[2] ? decodeURIComponent(mDoc[2]) : null;
      if (!did && method === 'POST') return saveShowroomDoc(env, user, sid, null, body);
      if (did && mDoc[3] && method === 'POST') return renewShowroomDoc(env, user, sid, did, body);
      if (did && !mDoc[3] && method === 'PUT') return saveShowroomDoc(env, user, sid, did, body);
      if (did && !mDoc[3] && method === 'DELETE') return deleteShowroomDoc(env, sid, did);
    }
    const mSr = path.match(/^\/api\/showrooms\/([^/]+)$/);
    if (mSr && method === 'PUT') return saveShowroom(env, user, decodeURIComponent(mSr[1]), body);
    if (mSr && method === 'DELETE') return deleteShowroom(env, decodeURIComponent(mSr[1]));
    throw new HttpError(404, 'المسار غير موجود');
  }
  // --- مستحقات الموظفين: العرض بصلاحيات عرض المصروفات (‎_own لمستحقاتك)، والتسجيل والصرف والتعديل للإدارة (‎_all) ---
  if (path === '/api/dues' && method === 'GET') { requireAnyPerm(user, ['expenses.view_own', 'expenses.view_all']); return listDues(env, user); }
  if (path === '/api/dues' && method === 'POST') { requirePerm(user, 'expenses.add_all'); return saveDue(env, user, body); }
  if (path === '/api/dues/pay' && method === 'POST') { requirePerm(user, 'expenses.add_all'); return payDues(env, user, body); }
  if (path === '/api/dues/unpay' && method === 'POST') { requirePerm(user, 'expenses.delete_all'); return unpayDues(env, user, body); }
  const mDue = path.match(/^\/api\/dues\/([^/]+)$/);
  if (mDue && method === 'PUT') { requirePerm(user, 'expenses.edit_all'); return updateDue(env, user, decodeURIComponent(mDue[1]), body); }
  if (mDue && method === 'DELETE') { requirePerm(user, 'expenses.delete_all'); return deleteDue(env, user, decodeURIComponent(mDue[1])); }
  if (path === '/api/reports/expenses-summary' && method === 'GET') {
    requireAnyPerm(user, ['expenses.view_own', 'expenses.view_all']);
    return expensesSummary(env, user, new URL(request.url).searchParams);
  }

  // --- إشعارات واتساب (Click to Chat): كل مسار يفرض صلاحيته هنا، لا بإخفاء الأزرار ---
  if (path.startsWith('/api/wa/') || path === '/api/wa') {
    const sp = new URL(request.url).searchParams;
    if (path === '/api/wa' && method === 'GET') return waState(env, user);
    if (path === '/api/wa/recipients' && method === 'POST') return waAddRecipient(env, user, body);
    const mR = path.match(/^\/api\/wa\/recipients\/([^/]+)$/);
    if (mR && method === 'PUT') return waUpdateRecipient(env, user, decodeURIComponent(mR[1]), body);
    if (mR && method === 'DELETE') return waDeleteRecipient(env, user, decodeURIComponent(mR[1]));
    const mT = path.match(/^\/api\/wa\/templates\/([a-z_]+)$/);
    if (mT && method === 'PUT') return waSaveTemplate(env, user, mT[1], body);
    if (path === '/api/wa/events' && method === 'GET') return waListEvents(env, user, sp);
    if (path === '/api/wa/events-dismiss' && method === 'POST') return waDismissEvents(env, user, body);
    const mE = path.match(/^\/api\/wa\/events\/(.+)$/);
    if (mE && method === 'POST') return waSetEvent(env, user, decodeURIComponent(mE[1]), body);
    if (path === '/api/wa/sends' && method === 'POST') return waStartSend(env, user, body);
    const mS = path.match(/^\/api\/wa\/sends\/([^/]+)$/);
    if (mS && method === 'GET') return waGetSend(env, user, decodeURIComponent(mS[1]));
    if (mS && method === 'POST') return waSetSend(env, user, decodeURIComponent(mS[1]), body);
    if (path === '/api/wa/log' && method === 'GET') return waListLog(env, user);
    const mL = path.match(/^\/api\/wa\/log\/([^/]+)$/);
    if (mL && method === 'POST') return waSetLog(env, user, decodeURIComponent(mL[1]), body);
    throw new HttpError(404, 'المسار غير موجود');
  }

  // --- تقارير المناديب ---
  if (path === '/api/reports/mandoubs' && method === 'GET') { requirePerm(user, 'reports.view_all'); return mandoubsReport(env, user, new URL(request.url).searchParams); }
  // --- تقرير الطلبات والمدفوعات ---
  if (path === '/api/reports/orders-summary' && method === 'GET') { requireAnyPerm(user, ['reports.view_own', 'reports.view_all']); return ordersSummary(env, user, new URL(request.url).searchParams); }

  throw new HttpError(404, 'المسار غير موجود');
}

/* ------------------------------ بيانات تحديث التطبيق ------------------------------
   المصدر الرسمي الوحيد لملف APK هو إصدارات GitHub لهذا المستودع (HTTPS).
   الأولوية لمتغيّرات البيئة (تُضبط من لوحة Cloudflare):
     APP_UPDATE_VERSION  اسم الإصدار (مثال 1.0.13)
     APP_UPDATE_CODE     رقم البناء (مثال 10013) — يُقبل فقط إن وافق معادلة الإصدار
     APP_UPDATE_URL      رابط APK — يجب أن ينتهي بـ asalh-najd-<الإصدار>.apk ضمن مسار الإصدارات
     APP_UPDATE_SHA256   بصمة SHA-256 لنفس الإصدار (64 خانة hex)؛ غيابها = null
   وإلا تُستخدم القيم الافتراضية المضمّنة (UPDATE_FALLBACK_*) — تُحدَّث في إجراء
   نشر الإصدار بعد بناء APK والتحقق منه وحساب بصمته الفعلية (لا بصمة قبلها).
   اتساق صارم: بيانات جزئية أو متضاربة لا تُقدَّم كاستجابة سليمة —
   بصمة إصدار آخر لا تُستخدم مع إصدار آخر (null ترفض التنزيل)، ورابط لا يطابق
   الإصدار = apkUrl فارغ (التطبيق يعرض خطأ لا تنزيلًا خاطئاً).
   fail-closed: رابط خارج المسار الرسمي يُصفَّر، وبصمة فاسدة تُهمل (null)
   فيرفض التطبيق التنزيل بدل تثبيت ملف غير موثوق. */
const UPDATE_APK_ALLOW = 'https://github.com/ialshareef/majlis-orders/releases/download/';
/** أصل ملف الملف التعريفي PDF: المستودع العام عبر شبكة jsDelivr، ثم «vالإصدار/المسار» */
const PROFILE_PDF_BASE = 'https://cdn.jsdelivr.net/gh/ialshareef/majlis-orders@';
const UPDATE_FALLBACK_VERSION = '1.1.59';
// بصمة asalh-najd-1.1.43.apk (إصدار GitHub v1.1.43، بناء CI الموقّع — مُتحقَّق منها بعد التنزيل:
// versionName 1.1.43 وversionCode 10143، ونفس شهادة توقيع 1.1.42).
const UPDATE_FALLBACK_SHA256 = '1b4212a49599eaa268d851aea277daf694a0eaf643365f0cc2386622dec65508';
const UPDATE_FALLBACK_NOTES = [
  'قسم جديد «المعارض»: وثائق كل معرض (رخص، عدادات، عقود) وتنبيه قبل انتهائها',
  'زر «جددت» يمدّ تاريخ الانتهاء سنة (قابلة للتعديل) ويحفظ سجل التجديد',
];

function versionCodeOfName(v) {
  const p = String(v || '').split('.').map((n) => parseInt(n, 10));
  if (p.length >= 2 && p.every((n) => Number.isInteger(n) && n >= 0)) {
    return p[0] * 10000 + (p[1] || 0) * 100 + (p[2] || 0);
  }
  return 1;
}

function shaOk(s) { return /^[0-9a-f]{64}$/.test(String(s || '').trim().toLowerCase()); }

async function appApk(env, url, cors) {
  const m = appUpdateMeta(env);
  if (!m.apkUrl) return json({ ok: false, error: 'لا يوجد ملف تحديث منشور' }, 404, cors);
  // /api/app-apk/asalh-najd-<الإصدار>.apk — اسم ملف إصدار قديم = 409 (أعد فحص التحديث)
  const file = decodeURIComponent((url.pathname.split('/')[3] || ''));
  if (file && file !== 'asalh-najd-' + m.versionName + '.apk') return json({ ok: false, error: 'إصدار غير متاح — أعد فحص التحديث' }, 409, cors);
  let r;
  try {
    r = await fetch(m.apkUrl, { redirect: 'follow', cf: { cacheEverything: true, cacheTtl: 86400 } });
  } catch (_) {
    return json({ ok: false, error: 'تعذّر جلب ملف التحديث' }, 502, cors);
  }
  if (!r.ok || !r.body) return json({ ok: false, error: 'تعذّر جلب ملف التحديث' }, 502, cors);
  const h = new Headers(cors);
  h.set('Content-Type', 'application/vnd.android.package-archive');
  const len = r.headers.get('content-length');
  if (len) h.set('Content-Length', len);
  h.set('Content-Disposition', 'attachment; filename="asalh-najd-' + m.versionName + '.apk"');
  h.set('Cache-Control', 'public, max-age=3600');
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Access-Control-Expose-Headers', 'Content-Length');
  return new Response(r.body, { status: 200, headers: h });
}

function appUpdateMeta(env) {
  const e = env || {};
  const envVer = String(e.APP_UPDATE_VERSION || '').trim();
  const usingEnv = !!envVer && /^\d+\.\d+\.\d+([-+][0-9A-Za-z.\-]+)?$/.test(envVer);
  const versionName = usingEnv ? envVer : UPDATE_FALLBACK_VERSION;
  // رقم البناء يُشتق من اسم الإصدار بمعادلة الإصدار نفسها؛
  // APP_UPDATE_CODE يُقبل فقط إن وافق المعادلة (بيانات متضاربة = تُهمَل)
  const derivedCode = versionCodeOfName(versionName);
  let versionCode = Number(e.APP_UPDATE_CODE);
  if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode !== derivedCode) {
    versionCode = derivedCode;
  }
  // الرابط: من البيئة إن كان متسقاً مع الإصدار، وإلا يُبنى من الإصدار؛
  // أي خيار لا ينتهي بـ asalh-najd-<الإصدار>.apk أو خارج المسار الرسمي = فارغ
  const envUrl = String(e.APP_UPDATE_URL || '').trim();
  const wantedUrl = envUrl || (UPDATE_APK_ALLOW + 'v' + versionName + '/asalh-najd-' + versionName + '.apk');
  let apkUrl = '';
  if (wantedUrl.startsWith(UPDATE_APK_ALLOW) && wantedUrl.endsWith('/asalh-najd-' + versionName + '.apk')) {
    apkUrl = wantedUrl;
  }
  // البصمة: من نفس الإصدار حصراً — إصدار البيئة بلا بصمة = null (لا تُستعمل
  // بصمة الافتراضي مع إصدار آخر)، وملاحظات الإصدار تُعرض فقط عند تطابقها
  let sha = null;
  const rawSha = usingEnv ? e.APP_UPDATE_SHA256 : UPDATE_FALLBACK_SHA256;
  if (shaOk(rawSha)) sha = String(rawSha).trim().toLowerCase();
  const notes = (!usingEnv || envVer === UPDATE_FALLBACK_VERSION) ? UPDATE_FALLBACK_NOTES.slice() : [];
  return {
    versionName,
    versionCode,
    apkUrl,
    sha256: sha,
    mandatory: false,
    releaseNotes: notes,
  };
}

/* ------------------------------ بوابة العميل ------------------------------
   - التوكن 64-hex عشوائي (crypto) لا يُخمَّن ولا يحمل أي معلومة.
   - الرقم العام (MJ-…) للعرض فقط وليس مفتاح أمان: لا يفتح شيئاً وحده.
   - كل مسار عميل يقرأ صفّه حصراً (WHERE token=?) بعد تحقق الشكل والانتهاء.
   - التوكن لا يظهر أبداً في مسارات الموظفين ولا في العرض العام ولا السجلات. */
const DESIGN_STATUSES = ['new', 'reviewing', 'contacted', 'converted', 'closed'];
const DESIGN_TTL_DAYS = 180;

function requireStaff(user) {
  if (!user || (user.role !== 'admin' && user.role !== 'staff')) throw new HttpError(403, 'هذه العملية للموظفين فقط');
}

function designTokenOf(request) {
  return request.headers.get('x-design-token') || null;
}

async function portalRow(env, token) {
  const t = String(token || '');
  if (!/^[0-9a-f]{64}$/.test(t)) throw new HttpError(401, 'جلسة التصميم غير صالحة');
  const row = await env.DB.prepare('SELECT * FROM customer_designs WHERE token = ?').bind(t).first();
  if (!row) throw new HttpError(401, 'جلسة التصميم غير صالحة');
  if (row.expires_at && row.expires_at < now()) throw new HttpError(401, 'انتهت جلسة التصميم');
  return row;
}

/* حد بسيط ضد الإغراق: 60 جلسة/عرض للعنوان في الساعة (جدول login_fail نفسه) */
async function portalThrottle(env, request) {
  const ip = (request && request.headers.get('CF-Connecting-IP')) || 'unknown';
  const k = 'portal:' + ip;
  const t = now();
  const hourAgo = new Date(Date.now() - 3600000).toISOString();
  const row = await env.DB.prepare('SELECT n, first_at FROM login_fail WHERE k = ?').bind(k).first();
  const n = row && row.first_at > hourAgo ? Number(row.n) + 1 : 1;
  const first = row && row.first_at > hourAgo ? row.first_at : t;
  if (n > 60) throw new HttpError(429, 'طلبات كثيرة. حاول لاحقاً.');
  await env.DB.prepare('INSERT INTO login_fail (k, n, first_at, until) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n, first_at = excluded.first_at, until = excluded.until')
    .bind(k, n, first, null).run();
}

function emptyDesign() {
  return {
    walls: [
      { len: 5, angle: 0 }, { len: 4, angle: 90 },
      { len: 5, angle: 180 }, { len: 4, angle: 270 },
    ],
    openings: [], pieces: [], cornerMode: 'deduct',
  };
}

async function portalSession(env, request, body) {
  await portalThrottle(env, request);
  const token = randomToken();
  const t = now();
  const exp = new Date(Date.now() + DESIGN_TTL_DAYS * 86400000).toISOString();
  const id = uid(), design = JSON.stringify(emptyDesign());
  const src = visitSource(body && body.src);
  try {
    await env.DB.prepare("INSERT INTO customer_designs (id, token, status, design, contact_requested, created_at, updated_at, expires_at, src) VALUES (?, ?, 'draft', ?, 0, ?, ?, ?, ?)")
      .bind(id, token, design, t, t, exp, src).run();
  } catch (e) {
    // قاعدة لم يُضف إليها العمود بعد (ensureSeed): لا يتعطل بدء التصميم أبداً بسبب الإحصاء
    if (!/no such column|has no column/i.test(String(e && e.message))) throw e;
    await env.DB.prepare("INSERT INTO customer_designs (id, token, status, design, contact_requested, created_at, updated_at, expires_at) VALUES (?, ?, 'draft', ?, 0, ?, ?, ?)")
      .bind(id, token, design, t, t, exp).run();
  }
  return { ok: true, token, expiresAt: exp };
}

/* روابط آمنة فقط: https بلا مسافات ولا أقواس — تُصفَّر غيرها بدل رفض الطلب كله */
function safeUrl(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (!/^https:\/\//i.test(s) || /[\s<>"]/.test(s)) return '';
  try { const u = new URL(s); return u.protocol === 'https:' ? u.href : ''; }
  catch (_) { return ''; }
}

async function shopSettings(env) {
  const r = await env.DB.prepare('SELECT data FROM settings WHERE id = 1').first();
  return safeParse(r && r.data, {}) || {};
}

async function portalSettings(env) {
  const s = await shopSettings(env);
  return {
    ok: true,
    settings: {
      shopName: String(s.shopName || 'أصالة نجد'),
      tagline: String(s.tagline || '').slice(0, 140),
      logoUrl: safeUrl(s.logoUrl),
      phone: String(s.phone || ''),
      mapsUrl: safeUrl(s.mapsUrl),
      whatsapp: safeUrl(s.whatsapp),
      tiktok: safeUrl(s.tiktok),
      instagram: safeUrl(s.instagram),
      snapchat: safeUrl(s.snapchat),
      aiDesign: { enabled: aiAvailable(env) && s.aiDesignEnabled !== false },
    },
  };
}

async function portalCatalog(env) {
  const r = await env.DB.prepare('SELECT data FROM items ORDER BY updated_at').all();
  const out = [];
  for (const row of r.results) {
    const i = safeParse(row.data);
    if (!i || typeof i !== 'object' || !i.id || i.active === false) continue;
    if (out.length >= 2000) break;
    out.push({
      id: String(i.id).slice(0, 64),
      name: String(i.name || '').slice(0, 80),
      category: String(i.category || ''),
      color: String(i.color || ''),
      fabric: String(i.fabric || '').slice(0, 40),
      depth: i.depth == null ? null : Number(i.depth),
      w: i.w == null ? null : Number(i.w),
      h: i.h == null ? null : Number(i.h),
      shape: String(i.shape || ''),
    });
  }
  return { ok: true, items: out };
}

function portalPublic(row) {
  return {
    id: row.id,
    number: row.public_no ? 'MJ-' + row.public_no : null,
    status: row.status,
    design: safeParse(row.data || row.design, null),
    name: row.customer_name || '',
    phone: row.customer_phone || '',
    contactRequested: !!row.contact_requested,
    orderId: row.order_id || null,
    orderNumber: row.order_number == null ? null : Number(row.order_number),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function portalGet(env, request) {
  const row = await portalRow(env, designTokenOf(request));
  return Object.assign({ ok: true }, portalPublic(row));
}

/* تحقق هندسي صارم: أرقام حقيقية محدودة فقط، وأعداد عناصر بسقوف معقولة */
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
function checkDesign(d) {
  const bad = () => { throw new HttpError(400, 'التصميم غير صالح'); };
  if (!d || typeof d !== 'object') bad();
  if (!Array.isArray(d.walls) || d.walls.length > 40) bad();
  for (const w of d.walls) {
    if (!w || typeof w !== 'object' || !isNum(w.len) || w.len < 0.3 || w.len > 50 || !isNum(w.angle)) bad();
  }
  if (d.openings !== undefined) {
    if (!Array.isArray(d.openings) || d.openings.length > 60) bad();
    for (const o of d.openings) {
      if (!o || typeof o !== 'object' || !Number.isInteger(o.wall) || o.wall < 0 || o.wall > 39) bad();
      if (!isNum(o.t) || !isNum(o.w) || o.w <= 0 || o.w > 30) bad();
      if (!['door', 'window', 'mashab', 'tv'].includes(o.type)) bad();
    }
  }
  if (d.pieces !== undefined) {
    if (!Array.isArray(d.pieces) || d.pieces.length > 200) bad();
    for (const p of d.pieces) {
      if (!p || typeof p !== 'object' || !['sofa', 'acc', 'free', 'column'].includes(p.kind)) bad();
      if (p.kind === 'sofa' && p.seating !== undefined && !['floor', 'sofa', 'arabic', 'raised'].includes(p.seating)) bad();
      for (const f of ['w', 'h']) if (!isNum(p[f]) || p[f] < 0.1 || p[f] > 30) bad();
      for (const f of ['x', 'y', 'rot']) if (p[f] !== undefined && !isNum(p[f])) bad();
      for (const f of ['itemId', 'woodId', 'fabricId', 'foamId']) {
        if (p[f] !== undefined && p[f] !== null && (typeof p[f] !== 'string' || p[f].length > 64)) bad();
      }
    }
  }
  if (d.cornerMode !== undefined && !['deduct', 'full'].includes(d.cornerMode)) bad();
  return true;
}

function cleanName(v) {
  const s = String(v || '').trim().replace(/\s+/g, ' ');
  if (s && (s.length < 2 || s.length > 60)) throw new HttpError(400, 'الاسم بين حرفين و60 حرفاً');
  return s;
}

function cleanPhone(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const d = s.replace(/[\s-]/g, '');
  if (!/^\+?\d{7,15}$/.test(d)) throw new HttpError(400, 'رقم الجوال غير صالح');
  return d;
}

async function portalSave(env, request, body) {
  const row = await portalRow(env, designTokenOf(request));
  checkDesign(body.design);
  const name = body.name !== undefined ? cleanName(body.name) : row.customer_name || '';
  const phone = body.phone !== undefined ? cleanPhone(body.phone) : row.customer_phone || '';
  const t = now();
  await env.DB.prepare('UPDATE customer_designs SET design = ?, customer_name = ?, customer_phone = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(body.design), name, phone, t, row.id).run();
  return { ok: true, updatedAt: t };
}

async function portalFinish(env, request) {
  const row = await portalRow(env, designTokenOf(request));
  let no = row.public_no;
  if (no == null) {
    const r = await env.DB.prepare("UPDATE counters SET value = value + 1 WHERE key = 'design_no' RETURNING value").first();
    if (!r) throw new HttpError(500, 'عدّاد أرقام التصاميم غير موجود');
    no = Number(r.value);
  }
const t = now();
  const status = row.status === 'draft' ? 'new' : row.status;
  await env.DB.prepare('UPDATE customer_designs SET public_no = ?, status = ?, updated_at = ? WHERE id = ?')
    .bind(no, status, t, row.id).run();
  // إكمال التصميم: عدّاد مجمّع فقط (لا اسم ولا جوال ولا معرّف جلسة)
  await recordAnalytics(env, request, 'design_finish');
  return { ok: true, number: 'MJ-' + no, status };
}

async function portalContact(env, request, body) {
  const row = await portalRow(env, designTokenOf(request));
  const name = cleanName(body.name);
  const phone = cleanPhone(body.phone);
  if (!name || !phone) throw new HttpError(400, 'الاسم ورقم الجوال مطلوبان لطلب التواصل');
  const t = now();
const status = row.status === 'draft' ? 'new' : row.status;
  await env.DB.prepare('UPDATE customer_designs SET customer_name = ?, customer_phone = ?, contact_requested = 1, status = ?, updated_at = ? WHERE id = ?')
    .bind(name, phone, status, t, row.id).run();
  // طلب تواصل: عدّاد مجمّع فقط — لا نخزّن أي تفصيل في جدول التحليلات
  await recordAnalytics(env, request, 'contact_request');
  return { ok: true };
}

/* عرض عام برقم التصميم فقط: هندسة + اسم المحل — بلا توكن ولا بيانات تواصل */
async function portalView(env, number, request) {
  await portalThrottle(env, request);
  const m = String(number || '').match(/^MJ-(\d{1,12})$/);
  if (!m) throw new HttpError(404, 'التصميم غير موجود');
  const row = await env.DB.prepare('SELECT public_no, design, created_at FROM customer_designs WHERE public_no = ?').bind(Number(m[1])).first();
  if (!row) throw new HttpError(404, 'التصميم غير موجود');
  const s = await shopSettings(env);
  return {
    ok: true,
    number: 'MJ-' + row.public_no,
    createdAt: row.created_at,
    shopName: String(s.shopName || 'أصالة نجد'),
    design: safeParse(row.design, null),
  };
}

/* ------------------------------ مصمّم الذكاء الاصطناعي (AI) ------------------------------
   بوابة العميل الذكي: POST /api/portal/ai-design — لا يكتب شيئاً في قاعدة البيانات إلا عدّاد المعدل:
   - بحد أقصى 15 طلباً في الساعة لكل IP+توكن (يُخزَّن في login_fail)
   - مزوّدان: (1) مزوّد خارجي متوافق مع OpenAI إن ضُبط السر AI_API_KEY (مع AI_BASE_URL / AI_MODEL)،
     وإلا (2) Cloudflare Workers AI عبر الربط env.AI — مجاني ضمن الحصة اليومية لحساب Cloudflare
     نفسه (بلا مفتاح ولا اشتراك؛ تجاوز الحصة يُرفض بخطأ ولا يُحتسب مالاً). WORKERS_AI_MODEL اختياري.
   - يُقيَّد النص والرد بحدود قصوى ويمرّ عبر التحقق قبل الحفظ. */
const AI_TEXT_MAX = 3000;
const AI_HISTORY_MAX = 8;
const AI_HISTORY_ITEM_MAX = 400;
const AI_MAX_QUESTION_ROUNDS = 2; // بعد جولتي أسئلة يُنشأ التصميم بالافتراضات (متى عُرف المقاس)
const AI_SPEC_MAX = 20000;
const AI_CONTENT_MAX = 64000;
const AI_RATE_LIMIT = 15;

async function aiThrottle(env, request, token) {
  const ip = (request && request.headers.get('CF-Connecting-IP')) || 'unknown';
  const k = 'ai:' + ip + ':' + String(token || '').slice(0, 12);
  const t = now();
  const hourAgo = new Date(Date.now() - 3600000).toISOString();
  const row = await env.DB.prepare('SELECT n, first_at FROM login_fail WHERE k = ?').bind(k).first();
  const n = row && row.first_at > hourAgo ? Number(row.n) + 1 : 1;
  const first = row && row.first_at > hourAgo ? row.first_at : t;
  if (n > AI_RATE_LIMIT) throw new HttpError(429, 'عدد طلبات التصميم الذكي كثير. حاول لاحقاً.');
  await env.DB.prepare('INSERT INTO login_fail (k, n, first_at, until) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n, first_at = excluded.first_at, until = excluded.until')
    .bind(k, n, first, null).run();
}

function aiNum(v, lo, hi, dflt) {
  if (v == null || v === '') return dflt === undefined ? null : dflt;
  if (typeof v === 'string') v = v.replace(/[\u0660-\u0669]/g, (c) => c.charCodeAt(0) - 0x0660).replace(/[\u06F0-\u06F9]/g, (c) => c.charCodeAt(0) - 0x06F0);
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace(/\u066B/g, '.'));
  if (!Number.isFinite(n)) return dflt === undefined ? null : dflt;
  return Math.min(hi, Math.max(lo, n));
}

function aiStr(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }

function aiSanitizeSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = {};
  const rw = aiNum(raw.roomW, 0.5, 30), rh = aiNum(raw.roomH, 0.5, 30);
  if (rw != null) s.roomW = rw;
  if (rh != null) s.roomH = rh;
  if (['floor', 'sofa', 'arabic', 'raised'].includes(raw.seating)) s.seating = raw.seating;
  const depth = aiNum(raw.depth, 0.3, 1.5);
  if (depth != null) s.depth = depth;
  const LIM = { door: [0.6, 2.5], window: [0.4, 4], tv: [0.8, 4], mashab: [0.6, 2.5] };
  for (const type of Object.keys(LIM)) {
    const o = raw[type];
    if (!o || typeof o !== 'object' || !Number.isInteger(o.wall) || o.wall < 0 || o.wall > 3) continue;
    const out = { wall: o.wall, w: aiNum(o.w, LIM[type][0], LIM[type][1], LIM[type][0]), side: o.side === 'end' ? 'end' : 'start' };
    const d = aiNum(o.distFromCorner, 0, 30);
    if (d != null && o.distFromCorner != null) out.distFromCorner = d;
    if (type === 'door') { out.swing = o.swing === 'out' ? 'out' : 'in'; out.hinge = o.hinge === 'left' ? 'left' : 'right'; }
    s[type] = out;
  }
  if (Array.isArray(raw.sofaWalls)) {
    const ws = [];
    for (const w of raw.sofaWalls) if (Number.isInteger(w) && w >= 0 && w <= 3 && ws.indexOf(w) < 0) ws.push(w);
    s.sofaWalls = ws.slice(0, 4);
  }
  if (raw.fabric != null && raw.fabric !== '') s.fabric = aiStr(raw.fabric, 60);
  if (raw.foam != null && raw.foam !== '') s.foam = aiStr(raw.foam, 60);
  if (Array.isArray(raw.accessories)) {
    const acc = [];
    for (const a of raw.accessories) {
      if (!a || typeof a !== 'object' || acc.length >= 12) continue;
      const name = aiStr(a.name, 60);
      if (!name) continue;
      acc.push({ name, qty: aiNum(a.qty, 1, 99, 1) });
    }
    s.accessories = acc;
  }
  const notes = aiStr(raw.notes, 400);
  if (notes) s.notes = notes;
  return s;
}

function aiSanitizeModelOut(parsed) {
  const out = { status: 'need_answers', note: '', questions: [], assumptions: [], issues: [], spec: null };
  if (!parsed || typeof parsed !== 'object') return out;
  out.status = ['ready', 'need_answers', 'invalid'].includes(parsed.status) ? parsed.status : 'need_answers';
  out.note = aiStr(parsed.note, 240).replace(/[`{}\[\]]/g, '');
  if (Array.isArray(parsed.questions)) {
    for (const q of parsed.questions) {
      if (out.questions.length >= 3) break;
      if (!q || typeof q !== 'object') continue;
      const text = aiStr(q.q, 300);
      if (!text) continue;
      const options = Array.isArray(q.options) ? q.options.slice(0, 5).map((x) => aiStr(x, 80)).filter(Boolean) : [];
      out.questions.push({ id: aiStr(q.id, 24) || 'q' + (out.questions.length + 1), q: text, options, multi: q.multi === true });
    }
  }
  if (Array.isArray(parsed.assumptions)) out.assumptions = parsed.assumptions.slice(0, 8).map((x) => aiStr(x, 200)).filter(Boolean);
  if (Array.isArray(parsed.issues)) out.issues = parsed.issues.slice(0, 6).map((x) => aiStr(x, 200)).filter(Boolean);
  out.spec = aiSanitizeSpec(parsed.spec);
  if (out.status === 'ready' && !out.spec) out.status = 'need_answers';
  return out;
}

async function aiCatalogBrief(env) {
  const brief = { fabrics: [], foams: [], accessories: [] };
  const specs = [
    { cat: 'fabric', key: 'fabrics', limit: 30 },
    { cat: 'foam', key: 'foams', limit: 10 },
    { cat: 'acc', key: 'accessories', limit: 40 },
  ];
  for (const { cat, key, limit } of specs) {
    const r = await env.DB.prepare(
      "SELECT data FROM items " +
      "WHERE (CASE WHEN json_valid(data) THEN json_extract(data, '$.category') END) = ? " +
      "AND json_valid(data) = 1 " +
      "AND (CASE WHEN json_valid(data) THEN json_type(data, '$.active') END) IS NOT 'false' " +
      "AND (CASE WHEN json_valid(data) THEN json_type(data, '$.id') END) IS NOT NULL " +
      "AND (CASE WHEN json_valid(data) THEN json_type(data, '$.id') END) != 'null' " +
      "AND NOT ((CASE WHEN json_valid(data) THEN json_type(data, '$.id') END) = 'text' AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.id') END) = '') " +
      "AND NOT ((CASE WHEN json_valid(data) THEN json_type(data, '$.id') END) IN ('integer', 'real', 'false') AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.id') END) = 0) " +
      "AND (CASE WHEN json_valid(data) THEN json_type(data, '$.name') END) IS NOT NULL " +
      "AND (CASE WHEN json_valid(data) THEN json_type(data, '$.name') END) != 'null' " +
      "AND NOT ((CASE WHEN json_valid(data) THEN json_type(data, '$.name') END) = 'text' AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.name') END) = '') " +
      "AND NOT ((CASE WHEN json_valid(data) THEN json_type(data, '$.name') END) IN ('integer', 'real', 'false') AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.name') END) = 0) " +
      "ORDER BY updated_at DESC LIMIT ?"
    ).bind(cat, limit).all();
    for (const row of r.results) {
      const i = safeParse(row.data);
      if (!i || typeof i !== 'object' || !i.id || i.active === false || !i.name) continue;
      const name = String(i.name).slice(0, 60);
      if (brief[key].length < limit) brief[key].push(name);
    }
  }
  return brief;
}

function aiSystemPrompt(brief) {
  return [
    'أنت مساعد تصميم مجالس لمحل «أصالة نجد». مهمتك: تحويل وصف العميل إلى مواصفات تصميم بأقل عدد من الأسئلة.',
    'أجب دائماً بكائن JSON واحد فقط بالمفاتيح: status, note, questions, assumptions, issues, spec. لا تكتب أي نص خارج JSON.',
    '',
    'قواعد الحوار:',
    '1) اقرأ «المواصفات الحالية» و«سجل المحادثة» وادمج معها كل ما في «رسالة العميل الآن». العميل قد يجيب عن عدة أسئلة في رسالة واحدة (كل سطر إجابة) — اعتمد كل الإجابات لا آخرها فقط.',
    '2) أعد spec كاملة دائماً (القديم + الجديد)، لا التغييرات فقط. لحذف عنصر طلب العميل إزالته ضع قيمته null.',
    '3) المعلومات الأساسية ثلاث: مقاس الغرفة، ونوع الجلسة، ومكان الباب. اسأل فقط عن الناقص منها، ولا تسأل عن شيء عرفته. إن كان المقاس مجهولاً فاسأل عن كل الناقص من الثلاث في الجولة نفسها.',
    '4) اسأل حتى 3 أسئلة قصيرة في المرة، ولكل سؤال من 2 إلى 5 خيارات قصيرة جاهزة. ضع multi:true للسؤال الذي يقبل أكثر من إجابة (مثل الإكسسوارات أو جدران الكنب).',
    '5) متى عرفت مقاس الغرفة فاجعل status = "ready" وافترض الباقي بخيارات شائعة واذكرها في assumptions (مثلاً: جلسة عربية، الباب في منتصف الجدار السفلي، الكنب على الجدران الخالية من الباب). لا تؤخر الإنشاء بأسئلة ثانوية مثل القماش واللون.',
    '6) status = "need_answers" فقط إذا كان المقاس مجهولاً أو الطلب متناقضاً. status = "invalid" إذا لم يكن الطلب عن تصميم مجلس أو غرفة جلوس.',
    '7) note: جملة أو جملتان للعميل بالعربية (أقل من 200 حرف) تلخص ما فهمته — بلا مصطلحات تقنية ولا أرقام جدران.',
    '',
    'مفاتيح spec:',
    '- roomW طول الغرفة و roomH عرضها بالمتر (0.5–30). في «6 في 4» أو «6×4»: roomW=6 و roomH=4.',
    '- seating: "arabic" جلسة عربية، "floor" جلسة أرضية (أرضي)، "sofa" كنب، "raised" جلسة مرتفعة. التزم بما كتبه العميل حرفياً: «أرضية» = "floor". depth عمق الجلسة بالمتر (0.3–1.5، الافتراضي 0.8).',
    '- الجدران أرقام: 0 الجدار السفلي (الأمامي)، 1 الأيمن، 2 العلوي (المقابل/الخلفي)، 3 الأيسر. الجداران 0 و2 طولهما roomW، والجداران 1 و3 طولهما roomH.',
    '- door و window و tv و mashab (مشب/موقد): كائن {wall, w, distFromCorner, side}. w العرض بالمتر (باب 0.6–2.5، نافذة 0.4–4، تلفاز 0.8–4، مشب 0.6–2.5). distFromCorner المسافة من الزاوية (اختياري) و side "start" أو "end". للباب أيضاً swing "in"/"out" و hinge "left"/"right".',
    '- «التلفاز مقابل الكنب» يعني جداراً لا كنب عليه ويقابل الجلسة الرئيسية.',
    '- sofaWalls: الجدران التي عليها جلسة، مصفوفة أرقام بلا تكرار (مثل [1,2,3]). «حرف U» = ثلاثة جدران، «حرف L» = جداران متجاوران، «على كل الجدران» = [0,1,2,3].',
    '- fabric و foam: اسم من المكتبة أدناه فقط إن طلبه العميل. accessories: [{name, qty}] من المكتبة أدناه (qty 1–99). notes: أي طلب لم تجد له مفتاحاً.',
    '',
    'questions: [{id, q, options, multi}]. assumptions: قائمة نصوص قصيرة. issues: تعارضات تحتاج انتباه العميل.',
    'الأقمشة المتاحة: ' + (brief.fabrics.join('، ') || 'لا توجد أقمشة محددة') + '.',
    'الإسفنج المتاح: ' + (brief.foams.join('، ') || 'لا يوجد إسفنج محدد') + '.',
    'الإكسسوارات المتاحة: ' + (brief.accessories.join('، ') || 'لا توجد إكسسوارات محددة') + '.',
  ].join('\n');
}

function aiUserMessage(text, spec, history) {
  const parts = ['المواصفات الحالية: ' + (spec ? JSON.stringify(spec) : 'لا توجد')];
  if (history.length) {
    parts.push('سجل المحادثة:');
    for (const h of history) parts.push((h.r === 'b' ? 'المساعد: ' : 'العميل: ') + h.t);
  }
  parts.push('رسالة العميل الآن: ' + text);
  return parts.join('\n');
}

/** هل يتوفّر مزوّد للتصميم الذكي؟ مفتاح خارجي أو ربط Workers AI */
function aiAvailable(env) {
  return !!(env && (env.AI_API_KEY || (env.AI && typeof env.AI.run === 'function')));
}

/* Workers AI: نموذج متعدد اللغات يفهم العربية ويلتزم بـ JSON، وبديل أخف عند فشله.
   الحصة المجانية 10,000 وحدة يومياً — الطلب الواحد ≈ 200 وحدة على النموذج الأول. */
const WORKERS_AI_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct-fp8-fast'];

async function aiCallWorkersAI(env, system, user) {
  const models = env.WORKERS_AI_MODEL ? [String(env.WORKERS_AI_MODEL)] : WORKERS_AI_MODELS;
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  let lastErr = null;
  for (const model of models) {
    for (const useFormat of [true, false]) {
      try {
        const input = { messages, max_tokens: 1600, temperature: 0.2 };
        if (useFormat) input.response_format = { type: 'json_object' };
        const out = await env.AI.run(model, input);
        let content = out && (out.response !== undefined ? out.response : out.result && out.result.response);
        if (content && typeof content === 'object') content = JSON.stringify(content);
        if (typeof content === 'string' && content.trim() && content.length <= AI_CONTENT_MAX) return content;
        lastErr = new Error('workers-ai empty');
      } catch (e) {
        lastErr = e;
      }
    }
  }
  const msg = String((lastErr && lastErr.message) || '');
  console.warn('ai-design failed: workers-ai ' + (/quota|limit|neuron|429|capacity/i.test(msg) ? 'quota' : 'error'));
  throw new HttpError(503, 'تعذّرت الاستجابة من خدمة التصميم حالياً. حاول مرة أخرى بعد قليل.');
}

async function aiCallModel(env, system, user) {
  if (!env.AI_API_KEY && env.AI && typeof env.AI.run === 'function') return aiCallWorkersAI(env, system, user);
  const base = String(env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = String(env.AI_MODEL || 'gpt-4o-mini');
  const attempt = async (useFormat) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const payload = { model, temperature: 0.2, max_tokens: 1600, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
      if (useFormat) payload.response_format = { type: 'json_object' };
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.AI_API_KEY },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      if (!res.ok) { const err = new Error('provider'); err.pStatus = res.status; throw err; }
      const data = await res.json().catch(() => null);
      const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (typeof content !== 'string' || !content.trim() || content.length > AI_CONTENT_MAX) { const err = new Error('provider content'); err.pStatus = 502; throw err; }
      return content;
    } finally { clearTimeout(timer); }
  };
  let err = null;
  for (const useFormat of [true, false]) {
    try { return await attempt(useFormat); }
    catch (e) {
      err = e;
      const st = e && e.pStatus;
      if (st && st >= 400 && st < 500 && st !== 400) break;
      if (!useFormat) break;
    }
  }
  console.warn('ai-design failed: ' + (err && err.name === 'AbortError' ? 'timeout' : err && err.pStatus ? 'status-' + err.pStatus : 'network'));
  throw new HttpError(503, 'تعذّرت الاستجابة من خدمة التصميم حالياً. حاول مرة أخرى بعد قليل.');
}

/* AI_CORE_START */
const AI_SEAT_WORDS = [['arabic', /عرب/], ['sofa', /كنب|كنبة|كنبات/], ['raised', /مرتفع/], ['floor', /أرض|ارض|قعدة أرضية/]];

/** مقاس الغرفة من نص العميل: «6×4»، «6 في 4»، «٥ × ٤»، «طولها 7 وعرضها 5». */
function aiParseRoomSize(text) {
  const t = String(text || '').replace(/[\u0660-\u0669]/g, (c) => c.charCodeAt(0) - 0x0660).replace(/[\u06F0-\u06F9]/g, (c) => c.charCodeAt(0) - 0x06F0).replace(/[\u066B،]/g, (c) => (c === '\u066B' ? '.' : c));
  const num = '(\\d{1,2}(?:[.,]\\d{1,2})?)';
  const ok = (n) => Number.isFinite(n) && n >= 1.5 && n <= 30;
  const f = (x) => Number(String(x).replace(',', '.'));
  let m = t.match(new RegExp(num + '\\s*(?:م|متر|m)?\\s*(?:×|x|X|\\*|في|ب)\\s*' + num));
  if (m && ok(f(m[1])) && ok(f(m[2]))) return { roomW: f(m[1]), roomH: f(m[2]) };
  const L = t.match(new RegExp('طول(?:ها|ه|\\s+الغرفة|\\s+المجلس)?\\s*(?:=|:)?\\s*' + num));
  const W = t.match(new RegExp('عرض(?:ها|ه|\\s+الغرفة|\\s+المجلس)?\\s*(?:=|:)?\\s*' + num));
  if (L && W && ok(f(L[1])) && ok(f(W[1]))) return { roomW: f(L[1]), roomH: f(W[1]) };
  return null;
}

/** ما الذي ما زال ناقصاً من المعلومات الأساسية؟ */
function aiMissing(spec) {
  const s = spec || {};
  const miss = [];
  if (s.roomW == null || s.roomH == null) miss.push('size');
  if (!s.seating) miss.push('seating');
  if (!s.door) miss.push('door');
  return miss;
}

const AI_DEFAULT_Q = {
  size: { id: 'size', q: 'كم مقاس الغرفة تقريباً (الطول × العرض بالمتر)؟', options: ['4 × 4', '5 × 4', '6 × 4', '7 × 5'], multi: false },
  seating: { id: 'seating', q: 'ما نوع الجلسة؟', options: ['جلسة عربية', 'أرضي', 'كنب', 'جلسة مرتفعة'], multi: false },
  door: { id: 'door', q: 'أين مكان الباب في المخطط؟', options: ['الجدار السفلي', 'الجدار الأيمن', 'الجدار العلوي', 'الجدار الأيسر'], multi: false },
};

/** دورة واحدة من المحادثة: تنظيف المدخلات ← النموذج ← دمج المواصفات وضمان التقدّم نحو الإنشاء. */
async function aiDesignCore(body, brief, callModel) {
  const rawText = body && body.text != null ? String(body.text) : '';
  if (rawText.trim().length > AI_TEXT_MAX) throw new HttpError(400, 'النص أطول من الحد المسموح (3000 حرف).');
  const text = aiStr(rawText, AI_TEXT_MAX);
  if (!text) throw new HttpError(400, 'اكتب وصفًا للطلب.');
  const history = [];
  if (Array.isArray(body.history)) {
    for (const h of body.history.slice(-AI_HISTORY_MAX)) {
      if (!h || typeof h !== 'object') continue;
      const t = aiStr(h.t, AI_HISTORY_ITEM_MAX);
      if (t) history.push({ r: h.r === 'b' ? 'b' : 'u', t });
    }
  }
  let prev = null;
  if (body.spec && typeof body.spec === 'object' && JSON.stringify(body.spec).length <= AI_SPEC_MAX) prev = aiSanitizeSpec(body.spec);
  const askedRounds = Math.max(history.filter((h) => h.r === 'b').length, Math.min(10, Math.max(0, Number(body.rounds) || 0)));

  const content = await callModel(aiSystemPrompt(typeof brief === 'function' ? await brief() : brief), aiUserMessage(text, prev, history));
  let parsed = null;
  try { parsed = JSON.parse(String(content).replace(/^﻿/, '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); } catch (e) { parsed = null; }
  if (!parsed || typeof parsed !== 'object') {
    console.warn('ai-design failed: bad-json');
    throw new HttpError(503, 'تعذّرت الاستجابة من خدمة التصميم. حاول مرة أخرى.');
  }
  const out = aiSanitizeModelOut(parsed);

  // دمج: ما سبق + ما أعاده النموذج (null = حذف) — لا تضيع إجابة سابقة إن نسيها النموذج
  const ms = parsed.spec && typeof parsed.spec === 'object' && !Array.isArray(parsed.spec) ? parsed.spec : {};
  const merged = Object.assign({}, prev || {}, out.spec || {});
  for (const k of Object.keys(ms)) if (ms[k] === null) delete merged[k];
  // مقاس مكتوب صراحةً في رسالة العميل يغلب تخمين النموذج
  const size = aiParseRoomSize(text);
  if (size) {
    const same = (merged.roomW === size.roomW && merged.roomH === size.roomH) || (merged.roomW === size.roomH && merged.roomH === size.roomW);
    if (!same) { merged.roomW = size.roomW; merged.roomH = size.roomH; }
  }
  // نوع جلسة مكتوب صراحةً في رسالة العميل يغلب تخمين النموذج
  for (const [v, re] of AI_SEAT_WORDS) if (re.test(text)) { merged.seating = v; break; }
  const spec = aiSanitizeSpec(merged) || {};
  const hasSize = spec.roomW != null && spec.roomH != null;
  // جدار التلفاز يبقى بلا جلسة (التلفاز مقابل الجلسة لا خلفها)
  if (spec.tv && Array.isArray(spec.sofaWalls) && spec.sofaWalls.includes(spec.tv.wall)) {
    const rest = spec.sofaWalls.filter((w) => w !== spec.tv.wall);
    if (rest.length) spec.sofaWalls = rest;
  }

  if (out.status !== 'invalid') {
    // جاهز متى عُرف المقاس واكتملت الأساسيات، أو بعد جولتي أسئلة — لا أسئلة ثانوية تؤخر الإنشاء
    if (hasSize && (out.status === 'ready' || askedRounds >= AI_MAX_QUESTION_ROUNDS || !out.questions.length || !aiMissing(spec).length)) {
      if (out.status !== 'ready') {
        out.assumptions.push('أكملتُ بقية التفاصيل بخيارات شائعة — يمكنك تعديلها بعد إنشاء التصميم.');
        out.note = 'تمام، عندي ما يكفي لتجهيز تصميمك.';
      }
      out.status = 'ready';
      out.questions = [];
    } else if (!hasSize) {
      out.status = 'need_answers';
      if (!out.questions.some((q) => /مقاس|طول|عرض|متر/.test(q.q))) out.questions.unshift(AI_DEFAULT_Q.size);
      // المقاس مجهول: اسأل عن كل الأساسيات الناقصة في جولة واحدة بدل جولات متتالية
      const asked = (re) => out.questions.some((q) => re.test(q.q));
      if (!spec.seating && !asked(/جلس/)) out.questions.push(AI_DEFAULT_Q.seating);
      if (!spec.door && !asked(/باب/)) out.questions.push(AI_DEFAULT_Q.door);
      out.questions = out.questions.slice(0, 3);
    }
    if (out.status === 'need_answers' && !out.questions.length) {
      for (const k of aiMissing(spec)) out.questions.push(AI_DEFAULT_Q[k]);
    }
  } else {
    out.questions = [];
  }
  const miss = aiMissing(spec);
  return {
    status: out.status, note: out.note, questions: out.questions, assumptions: out.assumptions.slice(0, 8), issues: out.issues,
    spec: Object.keys(spec).length ? spec : null,
    progress: { missing: miss, round: askedRounds + (out.status === 'need_answers' ? 1 : 0), maxRounds: AI_MAX_QUESTION_ROUNDS, canCreate: hasSize },
  };
}
/* AI_CORE_END */

async function portalAiDesign(env, request, body) {
  const token = designTokenOf(request);
  await portalRow(env, token);
  await aiThrottle(env, request, token);
  if (!aiAvailable(env)) throw new HttpError(503, 'خدمة التصميم بالذكاء الاصطناعي غير مفعّلة حالياً.');
  const settings = await shopSettings(env);
  if (settings.aiDesignEnabled === false) throw new HttpError(503, 'خدمة التصميم بالذكاء الاصطناعي غير مفعّلة حالياً.');
  const out = await aiDesignCore(body || {}, () => aiCatalogBrief(env), (system, user) => aiCallModel(env, system, user));
  console.warn('ai-design ok status=' + out.status);
  return { ok: true, ...out };
}

/* ------------------------------ تصاميم العملاء (موظفون) ------------------------------ */
async function listDesigns(env) {
  const r = await env.DB.prepare('SELECT id, public_no, status, customer_name, customer_phone, contact_requested, order_id, order_number, created_at, updated_at FROM customer_designs ORDER BY updated_at DESC LIMIT 500').all();
  return r.results.map((row) => ({
    id: row.id,
    number: row.public_no ? 'MJ-' + row.public_no : 'مسودة',
    status: row.status,
    name: row.customer_name || '',
    phone: row.customer_phone || '',
    contactRequested: !!row.contact_requested,
    orderId: row.order_id || null,
    orderNumber: row.order_number == null ? null : Number(row.order_number),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

async function getDesign(env, id) {
  if (typeof id !== 'string' || !id) throw new HttpError(404, 'التصميم غير موجود');
  const row = await env.DB.prepare('SELECT * FROM customer_designs WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'التصميم غير موجود');
  return Object.assign(portalPublic(row), { source: row.src || 'direct' });
}

async function updateDesign(env, id, body) {
  const row = await getDesign(env, id);
  const t = now();
  let status = row.status;
  if (body.status !== undefined) {
    if (!DESIGN_STATUSES.includes(body.status)) throw new HttpError(400, 'حالة غير صالحة');
    if (row.status === 'converted' && body.status !== 'converted' && body.status !== 'closed') {
      throw new HttpError(400, 'التصميم المحوَّل لطلب لا يعاد فتحه');
    }
    status = body.status;
  }
  let design = row.design;
  if (body.design !== undefined) { checkDesign(body.design); design = body.design; }
  await env.DB.prepare('UPDATE customer_designs SET status = ?, design = ?, updated_at = ? WHERE id = ?')
    .bind(status, JSON.stringify(design), t, row.id).run();
  return Object.assign({ ok: true }, portalPublic(Object.assign({}, row, { status, design: JSON.stringify(design), updated_at: t })));
}

/* حذف تصميم واحد: يزيل صفّه من بوابة العميل فقط.
   إن كان محوَّلاً لطلب فالطلب يحتفظ بنسخته المستقلة (design + fromDesignNo)،
   فالحذف لا يمس الطلب ولا أي بيانات مالية — ويُبلَّغ الواجهة بذلك لتُحذّر. */
async function deleteDesign(env, id, user) {
  const row = await getDesign(env, id);
  const t = now();
  await env.DB.prepare('DELETE FROM customer_designs WHERE id = ?').bind(row.id).run();
  const ev = { id: uid(), at: t, action: 'design-delete', userId: user.id, userName: user.name, designNo: row.number, orderNo: row.orderNumber || null, details: ['حذف تصميم ' + (row.number || '')] };
  await env.DB.prepare('INSERT INTO activity (id, at, data) VALUES (?, ?, ?)').bind(ev.id, t, JSON.stringify(ev)).run();
  return { ok: true, id: row.id, hadOrder: !!row.orderId, orderNumber: row.orderNumber || null };
}

/* حذف جملة: يتخطّى غير الموجود بصمت (سباق مع حذف فردي) ويسجّل حدثاً واحداً */
async function bulkDeleteDesigns(env, body, user) {
  const raw = Array.isArray(body && body.ids) ? body.ids : [];
  const ids = raw.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 64).slice(0, 200);
  if (!ids.length) throw new HttpError(400, 'لم يُحدَّد أي تصميم للحذف');
  const t = now();
  await env.DB.batch(ids.map((id) => env.DB.prepare('DELETE FROM customer_designs WHERE id = ?').bind(id)));
  const ev = { id: uid(), at: t, action: 'design-delete', userId: user.id, userName: user.name, details: ['حذف ' + ids.length + ' تصميم'] };
  await env.DB.prepare('INSERT INTO activity (id, at, data) VALUES (?, ?, ?)').bind(ev.id, t, JSON.stringify(ev)).run();
  return { ok: true, requested: ids.length, deleted: ids.length };
}

/* التحويل لطلب: صف طلب مالي جديد + ربط، والأصل محفوظ لا يُمسّ ولا يُحذف */
async function convertDesign(env, id, user) {
  const row = await getDesign(env, id);
  if (row.orderId) throw new HttpError(400, 'هذا التصميم محوَّل مسبقاً');
  const s = await shopSettings(env);
  const t = now();
  const r = await env.DB.prepare("UPDATE counters SET value = value + 1 WHERE key = 'order_no' RETURNING value").first();
  if (!r) throw new HttpError(500, 'عدّاد أرقام الطلبات غير موجود');
  const number = Number(r.value);
  const rec = {
    id: uid(),
    number,
    status: 'new',
    customer: { name: row.name || '', phone: row.phone || '' },
    design: row.design || emptyDesign(),
    payments: [],
    manualRows: [],
    discount: 0,
    subtotal: 0, vatAmount: 0, total: 0, paid: 0, remaining: 0,
    vat: { enabled: s.vatEnabled !== false, rate: Number(s.vatRate) || 0 },
    createdAt: t, updatedAt: t,
    createdBy: user.id, createdByName: user.name,
    fromDesignId: row.id, fromDesignNo: row.number,
    source: row.source || 'direct',   // مصدر زيارة العميل (تقرير «زيارات الموقع» حسب المصدر)
  };
  checkOrderFin(rec);
  const data = JSON.stringify(rec);
  const actEv = { id: uid(), at: t, action: 'design-convert', userId: user.id, userName: user.name, orderId: rec.id, orderNo: number, customer: rec.customer.name || '', total: 0, details: ['تحويل من تصميم ' + (row.number || '')] };
  const st = [
    env.DB.prepare('INSERT INTO orders (id, number, status, customer_name, created_by, created_at, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(rec.id, number, 'new', rec.customer.name || '', user.id, t, data, t),
    env.DB.prepare('UPDATE customer_designs SET order_id = ?, order_number = ?, status = ?, updated_at = ? WHERE id = ?')
      .bind(rec.id, number, 'converted', t, row.id),
    env.DB.prepare('INSERT INTO activity (id, at, data) VALUES (?, ?, ?)').bind(actEv.id, t, JSON.stringify(actEv)),
  ];
  const waNew = await waQueueEvents(env, (sql, ...a) => st.push(env.DB.prepare(sql).bind(...a)), waOrderEvents(null, rec, number, s.currency || 'ر.س', user, t), user);
  await env.DB.batch(st);
  const out = { ok: true, orderId: rec.id, number };
  const waShow = await waVisibleNew(env, user, waNew);
  if (waShow.length) out.wa = waShow;
  return out;
}

/* ------------------------------ المصروفات ------------------------------ */

/* المصروف: البيان (name) والمبلغ والتاريخ (expense_date) والتصنيف والملاحظة، ومن سجّله
   (created_by — دائماً المُسجِّل، أو موظف آخر لمن يملك expenses.add_all)، وطلب مرتبط اختياري.
   ‎_own = مصروفاتك فقط، ‎_all = مصروفات الجميع — كل عملية بصلاحيتها (لا العرض بدل التعديل). */
const EXPENSE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const expenseDay = (e) => String(e.expense_date || e.created_at || '').slice(0, 10);
const expPerm = (user, action, row) => hasPerm(user, 'expenses.' + action + (row && row.created_by === user.id ? '_own' : '_all'), user.permissions);

/** قراءة الصفوف المرئية للمستخدم بعد تصفية الفترة (بتاريخ المصروف، وللقديم تاريخ إنشائه) */
async function visibleExpenses(env, user, query) {
  const from = String(query.get('from') || '');
  const to = String(query.get('to') || '');
  const userId = String(query.get('userId') || '');
  const canViewAll = hasPerm(user, 'expenses.view_all', user.permissions);
  const canViewOwn = hasPerm(user, 'expenses.view_own', user.permissions);
  if (!canViewAll && !canViewOwn) throw new HttpError(403, 'غير مصرح');
  const r = canViewAll
    ? await env.DB.prepare('SELECT * FROM expenses ORDER BY created_at DESC').all()
    : await env.DB.prepare('SELECT * FROM expenses WHERE created_by = ? ORDER BY created_at DESC').bind(user.id).all();
  return (r.results || []).filter((e) => {
    const d = expenseDay(e);
    if (from && d < from) return false;
    if (to && d > to) return false;
    if (userId && e.created_by !== userId) return false;
    return true;
  }).sort((a, b) => expenseDay(b).localeCompare(expenseDay(a)) || String(b.created_at).localeCompare(String(a.created_at)));
}

async function listExpenses(env, user, query) {
  const rows = await visibleExpenses(env, user, query);
  const users = new Map(((await env.DB.prepare('SELECT id, name FROM users').all()).results || []).map((u) => [u.id, u.name]));
  const orderIds = [...new Set(rows.map((e) => e.order_id).filter(Boolean))];
  const numbers = new Map();
  for (let i = 0; i < orderIds.length; i += 50) {
    const chunk = orderIds.slice(i, i + 50);
    const o = await env.DB.prepare(`SELECT id, number FROM orders WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
    for (const x of o.results || []) numbers.set(x.id, x.number);
  }
  return { ok: true, expenses: rows.map((e) => ({
    id: e.id, name: e.name, amount: Number(e.amount) || 0, category: e.category, note: e.note,
    expense_date: expenseDay(e), order_id: e.order_id || null, order_number: e.order_id ? (numbers.get(e.order_id) ?? null) : null,
    created_by: e.created_by, created_by_name: users.get(e.created_by) || '',
    created_at: e.created_at, updated_at: e.updated_at,
    can_edit: expPerm(user, 'edit', e), can_delete: expPerm(user, 'delete', e),
  })) };
}

/* عهدة الموظف (الاستلام): custody_receipts — مبلغ يستلمه موظف ليصرف منه، يسجّله هو أو من يملك expenses.add_all.
   الصلاحيات صلاحيات المصروفات نفسها على صاحب العهدة (user_id): ‎_own لعهدتك و‎_all لعهدة غيرك.
   الرصيد يُحسب في الواجهة: مجموع الاستلام − مصروفات صاحبها المسجّلة بعد أول استلام له. */
const CUSTODY_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS custody_receipts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, note TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)';
const custodyReady = new WeakSet();
async function ensureCustody(env) {
  if (custodyReady.has(env.DB)) return;
  await env.DB.prepare(CUSTODY_TABLE_SQL).run().catch(ignoreExistsObject);
  custodyReady.add(env.DB);
}
const custPerm = (user, action, row) => hasPerm(user, 'expenses.' + action + (row && row.user_id === user.id ? '_own' : '_all'), user.permissions);
const CUSTODY_MAX = 10000000;
function cleanCustody(body, row) {
  const b = body && typeof body === 'object' ? body : {};
  const amount = Number(b.amount !== undefined ? b.amount : (row ? row.amount : NaN));
  const note = String((b.note !== undefined ? b.note : (row ? row.note : '')) || '').trim().slice(0, 200) || null;
  if (!Number.isFinite(amount) || amount <= 0 || amount > CUSTODY_MAX) throw new HttpError(400, 'مبلغ غير صحيح — أدخل مبلغاً أكبر من صفر');
  return { amount: Math.round(amount * 100) / 100, note };
}
const custodyOut = (user, r, names) => ({
  id: r.id, user_id: r.user_id, user_name: names.get(r.user_id) || '', amount: Number(r.amount) || 0, note: r.note || '',
  created_by: r.created_by, created_by_name: names.get(r.created_by) || '', created_at: r.created_at, updated_at: r.updated_at,
  can_edit: custPerm(user, 'edit', r), can_delete: custPerm(user, 'delete', r),
});

/* المشتريات (فواتير الموردين): للإدارة فقط (costs.view_all) — أسعار الموردين أسرار تجارية.
   الاستيراد لا يكرر: فاتورة بالمورد ورقم الفاتورة نفسيهما تُتخطّى. */
const PURCHASES_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS purchases (id TEXT PRIMARY KEY, supplier TEXT NOT NULL, invoice_no TEXT, invoice_date TEXT, data TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)';
const purchasesReady = new WeakSet();
async function ensurePurchases(env) {
  if (purchasesReady.has(env.DB)) return;
  await env.DB.prepare(PURCHASES_TABLE_SQL).run().catch(ignoreExistsObject);
  purchasesReady.add(env.DB);
}
const PUR_CATS = ['fabric', 'foam', 'wood', 'acc', ''];
function cleanPurchase(p) {
  const bad = (f) => { throw new HttpError(400, 'فاتورة غير صالحة: ' + f); };
  if (!p || typeof p !== 'object') bad('شكل');
  const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const numv = (v, f) => { if (v === null || v === undefined || v === '') return null; const x = Number(v); if (!Number.isFinite(x) || Math.abs(x) > 100000000) bad(f); return Math.round(x * 1000) / 1000; };
  const supplier = str(p.supplier, 120);
  if (!supplier) bad('المورد');
  const date = str(p.invoice_date, 10);
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) bad('التاريخ');
  const lines = Array.isArray(p.lines) ? p.lines : [];
  if (!lines.length || lines.length > 200) bad('البنود');
  const L = lines.map((l, i) => {
    if (!l || typeof l !== 'object') bad('بند ' + (i + 1));
    const cat = str(l.category, 10);
    if (!PUR_CATS.includes(cat)) bad('فئة البند ' + (i + 1));
    const name = str(l.name, 160);
    if (!name) bad('اسم البند ' + (i + 1));
    return { name, code: str(l.code, 60), unit: str(l.unit, 20), qty: numv(l.qty, 'الكمية'), unitNet: numv(l.unitNet, 'السعر'),
      net: numv(l.net, 'الصافي'), vat: numv(l.vat, 'الضريبة'), total: numv(l.total, 'الإجمالي'), discount: numv(l.discount, 'الخصم'),
      category: cat, itemId: str(l.itemId, 64), sheetLen: numv(l.sheetLen, 'طول اللوح'), note: str(l.note, 200) };
  });
  const t = p.totals && typeof p.totals === 'object' ? p.totals : {};
  return { supplier, invoice_no: str(p.invoice_no, 60), invoice_date: date, vat_no: str(p.vat_no, 30), note: str(p.note, 300), order_id: str(p.order_id, 64), lines: L,
    totals: { net: numv(t.net, 'الصافي'), vat: numv(t.vat, 'الضريبة'), total: numv(t.total, 'الإجمالي') } };
}
async function listPurchases(env, user) {
  await ensurePurchases(env);
  const r = await env.DB.prepare('SELECT * FROM purchases').all();
  // الأحدث أولاً (بتاريخ الفاتورة ثم وقت الإدخال)؛ فاتورة بلا تاريخ في آخرها
  (r.results || []).sort((a, b) => String(b.invoice_date || '').localeCompare(String(a.invoice_date || '')) || String(b.created_at).localeCompare(String(a.created_at)));
  const names = new Map(((await env.DB.prepare('SELECT id, name FROM users').all()).results || []).map((u) => [u.id, u.name]));
  return { ok: true, purchases: (r.results || []).map((x) => ({ id: x.id, supplier: x.supplier, invoice_no: x.invoice_no || '', invoice_date: x.invoice_date || '',
    ...(safeParse(x.data, {}) || {}), created_by_name: names.get(x.created_by) || '', created_at: x.created_at })) };
}
async function importPurchases(env, user, body) {
  await ensurePurchases(env);
  const list = body && Array.isArray(body.purchases) ? body.purchases : null;
  if (!list || !list.length || list.length > 300) throw new HttpError(400, 'لا توجد فواتير صالحة للاستيراد');
  const clean = list.map(cleanPurchase);
  const existing = new Set(((await env.DB.prepare('SELECT supplier, invoice_no FROM purchases').all()).results || [])
    .filter((x) => x.invoice_no).map((x) => x.supplier + '|' + x.invoice_no));
  const st = [];
  let added = 0, skipped = 0;
  const t = now();
  for (const p of clean) {
    const key = p.supplier + '|' + p.invoice_no;
    if (p.invoice_no && existing.has(key)) { skipped++; continue; }
    if (p.invoice_no) existing.add(key);
    const { supplier, invoice_no, invoice_date, ...data } = p;
    st.push(env.DB.prepare('INSERT INTO purchases (id, supplier, invoice_no, invoice_date, data, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(uid(), supplier, invoice_no || null, invoice_date || null, JSON.stringify(data), user.id, t, t));
    added++;
  }
  for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  return { ok: true, added, skipped };
}
/** تحديث ربط الفاتورة: البنود بالأصناف (itemIds بالترتيب) و/أو الطلب المرتبط (orderId) — لا يغيّر الأرقام */
async function updatePurchase(env, user, id, body) {
  await ensurePurchases(env);
  const row = await env.DB.prepare('SELECT * FROM purchases WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'الفاتورة غير موجودة');
  const data = safeParse(row.data, {}) || {};
  const links = body && Array.isArray(body.itemIds) ? body.itemIds : null;
  const hasOrder = !!body && Object.prototype.hasOwnProperty.call(body, 'orderId');
  if (!links && !hasOrder) throw new HttpError(400, 'ربط غير صالح');
  if (links) {
    if (!Array.isArray(data.lines) || links.length !== data.lines.length) throw new HttpError(400, 'ربط غير صالح');
    data.lines = data.lines.map((l, i) => ({ ...l, itemId: String(links[i] == null ? '' : links[i]).slice(0, 64) }));
  }
  if (hasOrder) {
    const oid = String(body.orderId == null ? '' : body.orderId).slice(0, 64);
    if (oid && !(await env.DB.prepare('SELECT id FROM orders WHERE id = ?').bind(oid).first())) throw new HttpError(400, 'الطلب غير موجود');
    data.order_id = oid;
  }
  await env.DB.prepare('UPDATE purchases SET data = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(data), now(), id).run();
  return { ok: true };
}
async function deletePurchase(env, user, id) {
  await ensurePurchases(env);
  const row = await env.DB.prepare('SELECT id FROM purchases WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'الفاتورة غير موجودة');
  await env.DB.prepare('DELETE FROM purchases WHERE id = ?').bind(id).run();
  return { ok: true };
}

async function listCustody(env, user) {
  await ensureCustody(env);
  const all = hasPerm(user, 'expenses.view_all', user.permissions);
  if (!all && !hasPerm(user, 'expenses.view_own', user.permissions)) throw new HttpError(403, 'غير مصرح');
  const r = all
    ? await env.DB.prepare('SELECT * FROM custody_receipts ORDER BY created_at DESC').all()
    : await env.DB.prepare('SELECT * FROM custody_receipts WHERE user_id = ? ORDER BY created_at DESC').bind(user.id).all();
  const names = new Map(((await env.DB.prepare('SELECT id, name FROM users').all()).results || []).map((u) => [u.id, u.name]));
  return { ok: true, receipts: (r.results || []).map((x) => custodyOut(user, x, names)) };
}

async function saveCustody(env, user, body) {
  await ensureCustody(env);
  const f = cleanCustody(body, null);
  let owner = user.id;
  const want = body && body.user_id ? String(body.user_id) : '';
  if (want && want !== user.id) {
    // استلام باسم موظف آخر: لمن يملك add_all فقط، والموظف موجود
    if (!hasPerm(user, 'expenses.add_all', user.permissions)) throw new HttpError(403, 'غير مصرح');
    const u = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(want).first();
    if (!u) throw new HttpError(400, 'الموظف غير موجود');
    owner = u.id;
  } else if (!hasPerm(user, 'expenses.add_own', user.permissions)) {
    throw new HttpError(403, 'غير مصرح');
  }
  const id = uid();
  const t = now();
  await env.DB.prepare('INSERT INTO custody_receipts (id, user_id, amount, note, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, owner, f.amount, f.note, user.id, t, t).run();
  return { ok: true, receipt: { id, user_id: owner, amount: f.amount, note: f.note || '', created_by: user.id, created_at: t, updated_at: t } };
}

async function updateCustody(env, user, id, body) {
  await ensureCustody(env);
  const row = await env.DB.prepare('SELECT * FROM custody_receipts WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'الاستلام غير موجود');
  if (!custPerm(user, 'edit', row)) throw new HttpError(403, 'غير مصرح');
  const f = cleanCustody(body, row);
  await env.DB.prepare('UPDATE custody_receipts SET amount = ?, note = ?, updated_at = ? WHERE id = ?').bind(f.amount, f.note, now(), id).run();
  return { ok: true };
}

async function deleteCustody(env, user, id) {
  await ensureCustody(env);
  const row = await env.DB.prepare('SELECT * FROM custody_receipts WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'الاستلام غير موجود');
  if (!custPerm(user, 'delete', row)) throw new HttpError(403, 'غير مصرح');
  await env.DB.prepare('DELETE FROM custody_receipts WHERE id = ?').bind(id).run();
  return { ok: true };
}

/* ---------------- المعارض (الهجرة 012، بموافقة المالك 2026-12-29) ----------------
   كل معرض: الاسم والعنوان والملاحظات ووثائقه (رخصة، عداد، عقد…) بأرقامها وتواريخ إصدارها وانتهائها.
   «جددت» يمدّ تاريخ الانتهاء (افتراضياً سنة في الواجهة) ويحفظ سجل التجديد. للمديرين (الدور admin) فقط. */
function requireManager(user) {
  if (!user || user.role !== 'admin') throw new HttpError(403, 'المعارض للإدارة فقط');
}
const SHOWROOMS_TABLE_SQL = "CREATE TABLE IF NOT EXISTS showrooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)";
const showroomsReady = new WeakSet();
async function ensureShowrooms(env) {
  if (showroomsReady.has(env.DB)) return;
  await env.DB.prepare(SHOWROOMS_TABLE_SQL).run().catch(ignoreExistsObject);
  showroomsReady.add(env.DB);
}
const SR_DATE = (v) => { const d = String(v || '').trim(); return d && EXPENSE_DATE_RE.test(d) && !isNaN(Date.parse(d)) ? d : null; };
const srStr = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
// kind: showroom (معرض) أو staff (وثائق موظف: userId) — الجدول نفسه بلا هجرة
const srOut = (r) => { const d = safeParse(r.data, {}) || {}; return { id: r.id, name: r.name, sort: Number(r.sort) || 0, kind: d.kind === 'staff' ? 'staff' : 'showroom', userId: d.userId || null, address: d.address || '', notes: d.notes || '', docs: Array.isArray(d.docs) ? d.docs : [], updated_at: r.updated_at }; };
async function srRow(env, id) {
  await ensureShowrooms(env);
  const r = await env.DB.prepare('SELECT * FROM showrooms WHERE id = ?').bind(id).first();
  if (!r) throw new HttpError(404, 'المعرض غير موجود');
  return r;
}
async function srWrite(env, row, data, name) {
  await env.DB.prepare('UPDATE showrooms SET name = ?, data = ?, updated_at = ? WHERE id = ?').bind(name || row.name, JSON.stringify(data), now(), row.id).run();
}
async function listShowrooms(env) {
  await ensureShowrooms(env);
  let rows = (await env.DB.prepare('SELECT * FROM showrooms ORDER BY sort, created_at').all()).results || [];
  // أول استخدام: المعرضان الحاليان جاهزان للتعبئة (ويمكن تغيير الاسمين أو حذفهما)
  if (!rows.length) {
    const t = now();
    await env.DB.batch([['المعرض الصغير', 1], ['المعرض الكبير', 2]].map(([n, i]) => env.DB.prepare('INSERT INTO showrooms (id, name, sort, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(uid(), n, i, '{"docs":[]}', t, t)));
    rows = (await env.DB.prepare('SELECT * FROM showrooms ORDER BY sort, created_at').all()).results || [];
  }
  return { ok: true, showrooms: rows.map(srOut) };
}
async function saveShowroom(env, user, id, body) {
  await ensureShowrooms(env);
  const b = body || {};
  const name = srStr(b.name, 80);
  if (!name) throw new HttpError(400, 'اسم المعرض مطلوب');
  const t = now();
  if (!id) {
    let extra = {};
    if (b.kind === 'staff') {
      // وثائق موظف: مجموعة واحدة لكل مستخدم موجود
      const u = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(String(b.userId || '')).first();
      if (!u) throw new HttpError(400, 'الموظف غير موجود');
      const all = (await env.DB.prepare('SELECT id, data FROM showrooms').all()).results || [];
      const dup = all.find((r) => { const d = safeParse(r.data, {}) || {}; return d.kind === 'staff' && String(d.userId) === String(u.id); });
      if (dup) return { ok: true, id: dup.id };
      extra = { kind: 'staff', userId: u.id };
    }
    const m = await env.DB.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM showrooms').first();
    const nid = uid();
    await env.DB.prepare('INSERT INTO showrooms (id, name, sort, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(nid, name, (Number(m && m.m) || 0) + 1, JSON.stringify({ ...extra, address: srStr(b.address, 200), notes: srStr(b.notes, 1000), docs: [] }), t, t).run();
    return { ok: true, id: nid };
  }
  const row = await srRow(env, id);
  const d = safeParse(row.data, {}) || {};
  d.address = srStr(b.address !== undefined ? b.address : d.address, 200);
  d.notes = srStr(b.notes !== undefined ? b.notes : d.notes, 1000);
  await srWrite(env, row, d, name);
  return { ok: true, id };
}
async function deleteShowroom(env, id) {
  await srRow(env, id);
  await env.DB.prepare('DELETE FROM showrooms WHERE id = ?').bind(id).run();
  return { ok: true };
}
function cleanSrDoc(b, prev) {
  const x = b || {};
  const pick = (k) => (x[k] !== undefined ? x[k] : prev ? prev[k] : '');
  const label = srStr(pick('label'), 80);
  if (!label) throw new HttpError(400, 'اسم الوثيقة مطلوب (مثال: رخصة البلدية)');
  const issued = pick('issued') ? SR_DATE(pick('issued')) : null;
  const expiry = pick('expiry') ? SR_DATE(pick('expiry')) : null;
  if (pick('issued') && !issued) throw new HttpError(400, 'تاريخ الإصدار غير صالح');
  if (pick('expiry') && !expiry) throw new HttpError(400, 'تاريخ الانتهاء غير صالح');
  // التنبيه قبل الانتهاء بعدد أيام يحدده المستخدم لكل وثيقة (افتراضياً 30 في الواجهة)
  const ad = pick('alertDays');
  const alertDays = ad === '' || ad === null || ad === undefined ? null : Math.round(Number(ad));
  if (alertDays !== null && !(alertDays >= 1 && alertDays <= 365)) throw new HttpError(400, 'أيام التنبيه بين 1 و365');
  return { type: srStr(pick('type'), 30) || 'other', label, number: srStr(pick('number'), 80), issued, expiry, notes: srStr(pick('notes'), 500), alertDays };
}
async function saveShowroomDoc(env, user, sid, did, body) {
  const row = await srRow(env, sid);
  const d = safeParse(row.data, {}) || {};
  d.docs = Array.isArray(d.docs) ? d.docs : [];
  if (!did) {
    if (d.docs.length >= 100) throw new HttpError(400, 'الحد 100 وثيقة للمعرض');
    const doc = { id: uid(), ...cleanSrDoc(body, null), history: [], created_at: now() };
    d.docs.push(doc);
    await srWrite(env, row, d);
    return { ok: true, id: doc.id };
  }
  const i = d.docs.findIndex((x) => x && x.id === did);
  if (i < 0) throw new HttpError(404, 'الوثيقة غير موجودة');
  d.docs[i] = { ...d.docs[i], ...cleanSrDoc(body, d.docs[i]) };
  await srWrite(env, row, d);
  return { ok: true, id: did };
}
async function deleteShowroomDoc(env, sid, did) {
  const row = await srRow(env, sid);
  const d = safeParse(row.data, {}) || {};
  const before = (d.docs || []).length;
  d.docs = (d.docs || []).filter((x) => x && x.id !== did);
  if (d.docs.length === before) throw new HttpError(404, 'الوثيقة غير موجودة');
  await srWrite(env, row, d);
  return { ok: true };
}
/** «جددت»: تاريخ انتهاء جديد (بعد القديم) مع سجل: متى ومن ومن أي تاريخ إلى أي تاريخ */
async function renewShowroomDoc(env, user, sid, did, body) {
  const row = await srRow(env, sid);
  const d = safeParse(row.data, {}) || {};
  const doc = (d.docs || []).find((x) => x && x.id === did);
  if (!doc) throw new HttpError(404, 'الوثيقة غير موجودة');
  const expiry = SR_DATE(body && body.expiry);
  if (!expiry) throw new HttpError(400, 'تاريخ الانتهاء الجديد غير صالح');
  if (doc.expiry && expiry <= doc.expiry) throw new HttpError(400, 'تاريخ الانتهاء الجديد يجب أن يكون بعد الحالي');
  doc.history = (Array.isArray(doc.history) ? doc.history : []).concat([{ at: now(), by: user.name || '', from: doc.expiry || null, to: expiry }]).slice(-30);
  doc.issued = SR_DATE(body && body.issued) || doc.issued || null;
  doc.expiry = expiry;
  await srWrite(env, row, d);
  return { ok: true };
}

/* ---------------- مستحقات الموظفين (الهجرة 011، بموافقة المالك 2026-12-14) ----------------
   أتعاب يستحقها موظف (مشوار، مهمة) تُسجَّل الآن وتُصرف لاحقاً. غير المصروف لا يُحسب مصروفاً. الصرف يُعلّمها
   مصروفة ويُنشئ في الدفعة نفسها مصروفاً باسم من صرف (فيُخصم من عهدته) لكل طلب مرتبط (أو بلا طلب)، فيدخل
   تكلفة الطلب وتقارير المصروفات تلقائياً. حذف ذلك المصروف أو «إلغاء الصرف» يعيدها غير مصروفة. */
const DUES_TABLE_SQL = "CREATE TABLE IF NOT EXISTS staff_dues (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, note TEXT NOT NULL, due_date TEXT NOT NULL, order_id TEXT, status TEXT NOT NULL DEFAULT 'due', paid_at TEXT, paid_by TEXT, expense_id TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)";
const duesReady = new WeakSet();
async function ensureDues(env) {
  if (duesReady.has(env.DB)) return;
  await env.DB.prepare(DUES_TABLE_SQL).run().catch(ignoreExistsObject);
  duesReady.add(env.DB);
}
const DUE_MAX = 1000000;
const DUE_CATEGORY = 'أتعاب ومشاوير';
async function cleanDue(env, body, row) {
  const b = body && typeof body === 'object' ? body : {};
  const pick = (k, fb) => (b[k] !== undefined ? b[k] : fb);
  const amount = Number(pick('amount', row ? row.amount : NaN));
  const note = String(pick('note', row ? row.note : '') || '').trim().slice(0, 200);
  const dueDate = String(pick('due_date', row ? row.due_date : now().slice(0, 10)) || '').trim();
  let orderId = pick('order_id', row ? row.order_id : null);
  orderId = orderId ? String(orderId).slice(0, 64) : null;
  if (!note) throw new HttpError(400, 'البيان مطلوب (مثال: مشوار توصيل للطلب #1150)');
  if (!Number.isFinite(amount) || amount <= 0 || amount > DUE_MAX) throw new HttpError(400, 'مبلغ غير صحيح — أدخل مبلغاً أكبر من صفر');
  if (!EXPENSE_DATE_RE.test(dueDate) || isNaN(Date.parse(dueDate))) throw new HttpError(400, 'تاريخ غير صالح');
  if (orderId && !(await env.DB.prepare('SELECT id FROM orders WHERE id = ?').bind(orderId).first())) throw new HttpError(400, 'الطلب المرتبط غير موجود');
  return { amount: Math.round(amount * 100) / 100, note, dueDate, orderId };
}
/** نسخة مستحقات الطلب داخل بياناته (staffDues) لتدخل تكاليفه وربحه في كل مكان؛ تُعاد كتابتها بعد أي تغيير */
async function syncOrderDues(env, orderIds) {
  const ids = [...new Set((orderIds || []).filter(Boolean))];
  if (!ids.length) return;
  const names = new Map(((await env.DB.prepare('SELECT id, name FROM users').all()).results || []).map((u) => [u.id, u.name]));
  const ts = now(), st = [];
  for (const oid of ids) {
    const row = await env.DB.prepare('SELECT data FROM orders WHERE id = ?').bind(oid).first();
    const d = row && safeParse(row.data, null);
    if (!d) continue;
    const list = ((await env.DB.prepare('SELECT id, user_id, amount, note, due_date, status, paid_at FROM staff_dues WHERE order_id = ? ORDER BY due_date, created_at').bind(oid).all()).results || [])
      .map((x) => ({ id: x.id, userId: x.user_id, userName: names.get(x.user_id) || '', note: x.note, amount: Math.round(Number(x.amount || 0) * 100) / 100, date: x.due_date, paid: x.status === 'paid', paidAt: x.paid_at || null }));
    if (list.length) d.staffDues = list; else delete d.staffDues;
    d.updatedAt = ts;
    st.push(env.DB.prepare('UPDATE orders SET data = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(d), ts, oid));
  }
  if (st.length) await env.DB.batch(st);
}
/** مصروف صرفٍ بعد تعديل أو حذف أحد مستحقاته: مبلغه ووصفه يتبعان ما بقي، ويُحذف إن لم يبق شيء */
async function resyncPayoutExpense(env, eid) {
  if (!eid) return;
  const ds = (await env.DB.prepare('SELECT amount, note, due_date FROM staff_dues WHERE expense_id = ? ORDER BY due_date, created_at').bind(eid).all()).results || [];
  if (!ds.length) { await env.DB.prepare('DELETE FROM expenses WHERE id = ?').bind(eid).run(); return; }
  const amount = Math.round(ds.reduce((s, r) => s + Number(r.amount || 0), 0) * 100) / 100;
  const note = ds.map((r) => `${r.due_date}: ${r.note} (${Number(r.amount)})`).join(' • ').slice(0, 500);
  const e = await env.DB.prepare('SELECT name FROM expenses WHERE id = ?').bind(eid).first();
  const name = e ? String(e.name).replace(/ \(\d+\)$/, '') + (ds.length > 1 ? ` (${ds.length})` : '') : null;
  await env.DB.prepare('UPDATE expenses SET amount = ?, note = ?' + (name ? ', name = ?' : '') + ', updated_at = ? WHERE id = ?').bind(...[amount, note].concat(name ? [name] : []), now(), eid).run();
}
async function listDues(env, user) {
  await ensureDues(env);
  const all = hasPerm(user, 'expenses.view_all', user.permissions);
  const r = all ? await env.DB.prepare('SELECT * FROM staff_dues ORDER BY due_date DESC, created_at DESC').all()
    : await env.DB.prepare('SELECT * FROM staff_dues WHERE user_id = ? ORDER BY due_date DESC, created_at DESC').bind(user.id).all();
  const rows = r.results || [];
  const names = new Map(((await env.DB.prepare('SELECT id, name FROM users').all()).results || []).map((u) => [u.id, u.name]));
  const oids = [...new Set(rows.map((x) => x.order_id).filter(Boolean))];
  const nums = new Map();
  for (let i = 0; i < oids.length; i += 50) {
    const c = oids.slice(i, i + 50);
    ((await env.DB.prepare(`SELECT id, number FROM orders WHERE id IN (${c.map(() => '?').join(',')})`).bind(...c).all()).results || []).forEach((o) => nums.set(o.id, o.number));
  }
  const manage = hasPerm(user, 'expenses.add_all', user.permissions);
  return { ok: true, dues: rows.map((x) => ({ id: x.id, user_id: x.user_id, user_name: names.get(x.user_id) || '', amount: Number(x.amount) || 0, note: x.note, due_date: x.due_date,
    order_id: x.order_id || null, order_number: x.order_id ? (nums.get(x.order_id) ?? null) : null, status: x.status === 'paid' ? 'paid' : 'due',
    paid_at: x.paid_at || null, paid_by_name: x.paid_by ? (names.get(x.paid_by) || '') : '', expense_id: x.expense_id || null,
    created_by_name: names.get(x.created_by) || '', created_at: x.created_at,
    can_edit: manage && hasPerm(user, 'expenses.edit_all', user.permissions),
    can_delete: manage && hasPerm(user, 'expenses.delete_all', user.permissions),
    can_unpay: x.status === 'paid' && hasPerm(user, 'expenses.delete_all', user.permissions) })) };
}
async function saveDue(env, user, body) {
  await ensureDues(env);
  const uidv = String((body && body.user_id) || '');
  const u = uidv ? await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(uidv).first() : null;
  if (!u) throw new HttpError(400, 'اختر الموظف');
  const f = await cleanDue(env, body, null);
  const id = uid(), t = now();
  await env.DB.prepare('INSERT INTO staff_dues (id, user_id, amount, note, due_date, order_id, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, u.id, f.amount, f.note, f.dueDate, f.orderId, 'due', user.id, t, t).run();
  await syncOrderDues(env, [f.orderId]);
  return { ok: true, id };
}
async function updateDue(env, user, id, body) {
  await ensureDues(env);
  const row = await env.DB.prepare('SELECT * FROM staff_dues WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'المستحق غير موجود');
  const f = await cleanDue(env, body, row);
  // المصروف يبقى على طلبه: نقل مستحق مصروف لطلب آخر يحتاج إلغاء صرفه أولاً (مصروفه مربوط بالطلب الأول)
  if (row.status === 'paid' && (f.orderId || null) !== (row.order_id || null)) throw new HttpError(400, 'المستحق مصروف — ألغِ الصرف أولاً لتغيير طلبه');
  await env.DB.prepare('UPDATE staff_dues SET amount = ?, note = ?, due_date = ?, order_id = ?, updated_at = ? WHERE id = ?').bind(f.amount, f.note, f.dueDate, f.orderId, now(), id).run();
  if (row.status === 'paid') await resyncPayoutExpense(env, row.expense_id);
  await syncOrderDues(env, [row.order_id, f.orderId]);
  return { ok: true };
}
async function deleteDue(env, user, id) {
  await ensureDues(env);
  const row = await env.DB.prepare('SELECT * FROM staff_dues WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'المستحق غير موجود');
  await env.DB.prepare('DELETE FROM staff_dues WHERE id = ?').bind(id).run();
  // مستحق مصروف: يُنقص مصروف صرفه (أو يُحذف إن كان وحده) فلا يبقى مصروف بلا مستحق
  if (row.status === 'paid') await resyncPayoutExpense(env, row.expense_id);
  await syncOrderDues(env, [row.order_id]);
  return { ok: true };
}
/** صرف مستحقات موظف واحد: مصروف لكل طلب مرتبط (وواحد لغير المرتبط) باسم من صرف، في دفعة واحدة مع تعليمها مصروفة */
async function payDues(env, user, body) {
  await ensureDues(env);
  const ids = [...new Set((Array.isArray(body && body.ids) ? body.ids : []).map((x) => String(x || '')).filter(Boolean))].slice(0, 300);
  if (!ids.length) throw new HttpError(400, 'اختر المستحقات المراد صرفها');
  const payDate = String((body && body.pay_date) || now().slice(0, 10)).trim();
  if (!EXPENSE_DATE_RE.test(payDate) || isNaN(Date.parse(payDate))) throw new HttpError(400, 'تاريخ غير صالح');
  const rows = [];
  for (let i = 0; i < ids.length; i += 50) {
    const c = ids.slice(i, i + 50);
    rows.push(...(((await env.DB.prepare(`SELECT * FROM staff_dues WHERE id IN (${c.map(() => '?').join(',')})`).bind(...c).all()).results) || []));
  }
  if (rows.length !== ids.length) throw new HttpError(404, 'بعض المستحقات غير موجودة — حدّث الصفحة');
  if (rows.some((r) => r.status === 'paid')) throw new HttpError(409, 'بعض المستحقات صُرفت من قبل — حدّث الصفحة');
  const who = new Set(rows.map((r) => r.user_id));
  if (who.size !== 1) throw new HttpError(400, 'اصرف مستحقات موظف واحد في كل مرة');
  const emp = await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(rows[0].user_id).first();
  const empName = (emp && emp.name) || 'موظف';
  const groups = new Map();
  rows.forEach((r) => { const k = r.order_id || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
  const t = now(), st = [], expenses = [];
  for (const [oid, list] of groups) {
    const amount = Math.round(list.reduce((s, r) => s + Number(r.amount || 0), 0) * 100) / 100;
    const eid = uid();
    const name = `أتعاب — ${empName}` + (list.length > 1 ? ` (${list.length})` : '');
    const note = list.map((r) => `${r.due_date}: ${r.note} (${Number(r.amount)})`).join(' • ').slice(0, 500);
    st.push(env.DB.prepare('INSERT INTO expenses (id, name, amount, category, note, created_by, created_at, updated_at, expense_date, order_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(eid, name, amount, DUE_CATEGORY, note, user.id, t, t, payDate, oid || null));
    list.forEach((r) => st.push(env.DB.prepare("UPDATE staff_dues SET status = 'paid', paid_at = ?, paid_by = ?, expense_id = ?, updated_at = ? WHERE id = ? AND status = 'due'").bind(payDate, user.id, eid, t, r.id)));
    expenses.push({ id: eid, amount, order_id: oid || null });
  }
  await env.DB.batch(st);
  await syncOrderDues(env, rows.map((r) => r.order_id));
  const total = Math.round(expenses.reduce((s, e) => s + e.amount, 0) * 100) / 100;
  return { ok: true, paid: rows.length, total, expenses };
}
/** إلغاء صرف: يحذف المصروف الذي أنشأه الصرف ويعيد مستحقاته غير مصروفة */
async function unpayDues(env, user, body) {
  await ensureDues(env);
  const eid = String((body && body.expense_id) || '');
  if (!eid) throw new HttpError(400, 'صرف غير محدد');
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM staff_dues WHERE expense_id = ?').bind(eid).first();
  if (!n || !Number(n.n)) throw new HttpError(404, 'الصرف غير موجود');
  const affected = ((await env.DB.prepare('SELECT DISTINCT order_id FROM staff_dues WHERE expense_id = ?').bind(eid).all()).results || []).map((r) => r.order_id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM expenses WHERE id = ?').bind(eid),
    env.DB.prepare("UPDATE staff_dues SET status = 'due', paid_at = NULL, paid_by = NULL, expense_id = NULL, updated_at = ? WHERE expense_id = ?").bind(now(), eid),
  ]);
  await syncOrderDues(env, affected);
  return { ok: true, restored: Number(n.n) };
}

/** التحقق من حقول المصروف (جديد أو تعديل فوق صف قائم) */
async function cleanExpense(env, user, body, row) {
  const b = body && typeof body === 'object' ? body : {};
  const pick = (k, fallback) => (b[k] !== undefined ? b[k] : fallback);
  const name = String(pick('name', row ? row.name : '') || '').trim().slice(0, 200);
  const amount = Number(pick('amount', row ? row.amount : NaN));
  const category = String(pick('category', row ? row.category : '') || '').trim().slice(0, 60) || null;
  const note = String(pick('note', row ? row.note : '') || '').trim().slice(0, 500) || null;
  const expenseDate = String(pick('expense_date', row ? expenseDay(row) : now().slice(0, 10)) || '').trim();
  let orderId = pick('order_id', row ? row.order_id : null);
  orderId = orderId ? String(orderId) : null;
  if (!name) throw new HttpError(400, 'البيان مطلوب');
  if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, 'مبلغ غير صحيح — أدخل مبلغاً أكبر من صفر');
  if (!EXPENSE_DATE_RE.test(expenseDate) || isNaN(Date.parse(expenseDate))) throw new HttpError(400, 'تاريخ غير صالح');
  if (orderId && (!row || orderId !== row.order_id)) {
    const o = await env.DB.prepare('SELECT id, created_by FROM orders WHERE id = ?').bind(orderId).first();
    if (!o) throw new HttpError(400, 'الطلب المرتبط غير موجود');
    // الربط بطلب لا يكشف طلباً لا يحق للمستخدم رؤيته
    const own = o.created_by === user.id;
    if (!hasPerm(user, own ? 'orders.view_own' : 'orders.view_all', user.permissions)) throw new HttpError(403, 'لا يمكنك ربط المصروف بهذا الطلب');
  }
  return { name, amount, category, note, expenseDate, orderId };
}

async function saveExpense(env, user, body) {
  const f = await cleanExpense(env, user, body, null);
  let createdBy = user.id;
  if (body && body.created_by && body.created_by !== user.id) {
    // التسجيل باسم موظف آخر: لمن يملك add_all فقط، والموظف يجب أن يكون موجوداً
    if (!hasPerm(user, 'expenses.add_all', user.permissions)) throw new HttpError(403, 'غير مصرح');
    const u = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(String(body.created_by)).first();
    if (!u) throw new HttpError(400, 'الموظف غير موجود');
    createdBy = u.id;
  } else if (!hasPerm(user, 'expenses.add_own', user.permissions)) {
    throw new HttpError(403, 'غير مصرح');
  }
  const id = uid();
  const t = now();
  const st = [env.DB.prepare('INSERT INTO expenses (id, name, amount, category, note, created_by, created_at, updated_at, expense_date, order_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, f.name, f.amount, f.category, f.note, createdBy, t, t, f.expenseDate, f.orderId)];
  // تنبيه واتساب في الدفعة نفسها: لا تنبيه لمصروف لم يُحفظ
  let waNew = [];
  const active = await waActiveTypes(env);
  if (active && active.has('expense_created')) {
    const s = await shopSettings(env);
    let employee = user.name || '';
    if (createdBy !== user.id) { const u = await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(createdBy).first(); employee = (u && u.name) || employee; }
    let orderNumber = null;
    if (f.orderId) { const o = await env.DB.prepare('SELECT number FROM orders WHERE id = ?').bind(f.orderId).first(); orderNumber = o ? (o.number ?? null) : null; }
    waNew = await waQueueEvents(env, (sql, ...a) => st.push(env.DB.prepare(sql).bind(...a)), [{ id: 'expense_created:' + id, type: 'expense_created', orderId: f.orderId, orderNumber, refId: id,
      vars: { description: f.name, category: f.category || 'بلا تصنيف', amount: waMoney(f.amount, s.currency || 'ر.س'), employee, date: f.expenseDate, order_number: orderNumber ?? '' } }], user);
  }
  await env.DB.batch(st);
  const out = { ok: true, expense: { id, name: f.name, amount: f.amount, category: f.category, note: f.note, expense_date: f.expenseDate, order_id: f.orderId, created_by: createdBy, created_at: t, updated_at: t } };
  const waShow = await waVisibleNew(env, user, waNew);
  if (waShow.length) out.wa = waShow;
  return out;
}

async function updateExpense(env, user, id, body) {
  const row = await env.DB.prepare('SELECT * FROM expenses WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'المصروف غير موجود');
  // مصروف غيرك: لا تعديل بلا edit_all (ولا يُكشف وجوده لمن لا يرى إلا مصروفاته)
  if (!expPerm(user, 'edit', row)) throw new HttpError(403, 'غير مصرح');
  const f = await cleanExpense(env, user, body, row);
  const t = now();
  await env.DB.prepare('UPDATE expenses SET name = ?, amount = ?, category = ?, note = ?, expense_date = ?, order_id = ?, updated_at = ? WHERE id = ?')
    .bind(f.name, f.amount, f.category, f.note, f.expenseDate, f.orderId, t, id).run();
  return { ok: true, expense: { id, name: f.name, amount: f.amount, category: f.category, note: f.note, expense_date: f.expenseDate, order_id: f.orderId, created_by: row.created_by, created_at: row.created_at, updated_at: t } };
}

async function deleteExpense(env, user, id) {
  const row = await env.DB.prepare('SELECT * FROM expenses WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'المصروف غير موجود');
  if (!expPerm(user, 'delete', row)) throw new HttpError(403, 'غير مصرح');
  await env.DB.prepare('DELETE FROM expenses WHERE id = ?').bind(id).run();
  // مصروف أنشأه صرف مستحقات: تعود مستحقاته «غير مصروفة» (لا تبقى مصروفة بلا مصروف)
  try {
    await ensureDues(env);
    const aff = ((await env.DB.prepare('SELECT DISTINCT order_id FROM staff_dues WHERE expense_id = ?').bind(id).all()).results || []).map((r) => r.order_id);
    await env.DB.prepare("UPDATE staff_dues SET status = 'due', paid_at = NULL, paid_by = NULL, expense_id = NULL, updated_at = ? WHERE expense_id = ?").bind(now(), id).run();
    await syncOrderDues(env, aff);
  } catch (_) { /* */ }
  return { ok: true };
}

async function expensesSummary(env, user, query) {
  const rows = await visibleExpenses(env, user, query);
  let total = 0;
  const byCategory = {};
  for (const e of rows) {
    const a = Number(e.amount || 0);
    total += a;
    const c = e.category || 'بلا تصنيف';
    byCategory[c] = (byCategory[c] || 0) + a;
  }
  return { ok: true, total_amount: total, count: rows.length, by_category: byCategory };
}

/* ------------------------------ إشعارات واتساب (Click to Chat — يدوي ومجاني) ------------------------------
   - لا WhatsApp Cloud API ولا خدمة مدفوعة ولا أتمتة: الخادم يجهّز النص والرابط (wa.me)، والمستخدم
     يفتح محادثة واحدة في كل مرة ويضغط «إرسال» في واتساب بنفسه.
   - التنبيه يُنشأ فقط داخل دفعة D1 نفسها التي تحفظ الحدث (طلب جديد، دفعة، مصروف، تغيير حالة):
     فشل الحفظ = لا تنبيه، ومعرّفه ثابت من الحدث (INSERT OR IGNORE) فإعادة المحاولة لا تكرّره.
   - السجل لا يدّعي وصول الرسالة: «تم فتح واتساب» عند فتح الرابط، و«أكد المستخدم الإرسال يدوياً»
     بضغطة المستخدم فقط — Click to Chat لا يعطي أي تأكيد من واتساب.
   - الصلاحيات مستقلة: view (عرض الخدمة والسجل)، manage (المستلمون والقوالب)، send (الإرسال). */
const WA_TYPES = Object.freeze(['order_created', 'payment_received', 'expense_created', 'order_status']);
const WA_MAX_RECIPIENTS = 20;
const WA_MSG_MAX = 2000;
const WA_NAME_MAX = 60;
const WA_LOG_STATUSES = Object.freeze(['ready', 'opened', 'confirmed', 'skipped', 'failed']);
// الانتقالات المسموحة: «أكد الإرسال» لا يكون إلا بعد فتح المحادثة فعلاً، وهو نهائي
const WA_TRANSITIONS = Object.freeze({
  ready: ['opened', 'skipped', 'failed'],
  opened: ['opened', 'confirmed', 'skipped', 'failed'],
  failed: ['opened', 'skipped', 'failed'],
  skipped: ['opened', 'skipped'],
  confirmed: [],
});
const WA_DEFAULT_TEMPLATES = Object.freeze({
  order_created: '🔔 تنبيه جديد – أصالة نجد\n\nتم تسجيل طلب جديد.\n\nرقم الطلب: {order_number}\nالعميل: {customer_name}\nالمبلغ: {total}\n\nيرجى مراجعة الطلب في النظام.',
  payment_received: '💰 إشعار استلام دفعة – أصالة نجد\n\nرقم الطلب: {order_number}\nالمبلغ المستلم: {payment_amount}\nطريقة الدفع: {payment_method}\nالتاريخ: {date}',
  expense_created: '🧾 إشعار مصروف جديد – أصالة نجد\n\nالبيان: {description}\nالتصنيف: {category}\nالمبلغ: {amount}\nالموظف: {employee}\nالتاريخ: {date}',
  order_status: '🔔 تحديث حالة طلب – أصالة نجد\n\nرقم الطلب: {order_number}\nالحالة السابقة: {old_status}\nالحالة الجديدة: {new_status}\nالعميل: {customer_name}',
});
// المتغيرات المتاحة لكل نوع ومصدرها الفعلي في البيانات (تُعرض في شاشة القوالب)
const WA_VARS = Object.freeze({
  order_created: ['order_number', 'customer_name', 'total', 'status', 'employee', 'date'],
  payment_received: ['order_number', 'customer_name', 'payment_amount', 'payment_method', 'date', 'employee'],
  expense_created: ['description', 'category', 'amount', 'employee', 'date', 'order_number'],
  order_status: ['order_number', 'old_status', 'new_status', 'customer_name', 'total', 'employee', 'date'],
});
const WA_STATUS_LABELS = Object.freeze({ quote: 'عرض سعر', new: 'جديد', progress: 'قيد التنفيذ', done: 'اكتمال التنفيذ', delivered: 'تم التوصيل', cancelled: 'ملغي' });
const WA_PAY_METHODS = Object.freeze({ cash: 'نقداً', mada: 'مدى / شبكة', transfer: 'تحويل بنكي', card: 'بطاقة ائتمان', other: 'أخرى' });
const WA_PERM = Object.freeze({ view: 'notifications.whatsapp.view', manage: 'notifications.whatsapp.manage', send: 'notifications.whatsapp.send' });

/** تطبيع رقم الهاتف إلى صيغة دولية (أرقام فقط بلا +). السعودي المحلي (05… أو 5…) يُحوَّل إلى 9665… */
function waNormalizePhone(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return { error: 'رقم الهاتف مطلوب' };
  // أرقام عربية/فارسية ← لاتينية، وحذف المسافات والشرطات والأقواس والنقاط ومحارف الاتجاه الخفية
  s = s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6F0))
    .replace(/[\s\-(). ‎‏‪-‮⁦-⁩]/g, '');
  if (s.length > 20) return { error: 'رقم الهاتف طويل جداً' };
  let intl = false;
  if (s.startsWith('+')) { intl = true; s = s.slice(1); }
  else if (s.startsWith('00')) { intl = true; s = s.slice(2); }
  if (!/^\d+$/.test(s)) return { error: 'رقم الهاتف يحتوي رموزاً غير مسموحة — أرقام فقط مع + في البداية' };
  if (!intl) {
    if (/^05\d{8}$/.test(s)) s = '966' + s.slice(1);
    else if (/^5\d{8}$/.test(s)) s = '966' + s;
    else if (!s.startsWith('966')) return { error: 'أدخل الرقم مع رمز الدولة (مثل ‎+971…)، أو جوالاً سعودياً يبدأ بـ 05' };
  }
  if (/^9660\d{9}$/.test(s)) s = '966' + s.slice(4);          // خطأ شائع: ‎+966 05…
  if (s.startsWith('966')) {
    if (!/^9665\d{8}$/.test(s)) return { error: 'رقم سعودي غير صحيح: الجوال 9 أرقام تبدأ بـ 5 بعد 966' };
    return { phone: s };
  }
  if (s.startsWith('0')) return { error: 'رمز الدولة لا يبدأ بصفر' };
  if (s.length < 8 || s.length > 15) return { error: 'طول الرقم الدولي غير صحيح (8 إلى 15 رقماً مع رمز الدولة)' };
  return { phone: s };
}

/** نص صالح للرابط: أسطر موحّدة وبلا أنصاف أزواج UTF-16 (تُفشل encodeURIComponent) */
function waCleanText(t) {
  return String(t == null ? '' : t).replace(/\r\n?/g, '\n')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '$1')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

/** رابط Click to Chat — الرقم مُطبَّع والنص مرمَّز UTF-8 (العربية والرموز التعبيرية والأسطر) */
function waLink(phone, text) {
  return 'https://wa.me/' + String(phone).replace(/\D/g, '') + '?text=' + encodeURIComponent(waCleanText(text));
}

function waRender(body, vars) {
  return String(body || '').replace(/\{(\w+)\}/g, (m, k) => (vars && Object.prototype.hasOwnProperty.call(vars, k) && vars[k] !== null && vars[k] !== undefined && vars[k] !== '' ? String(vars[k]) : (vars && Object.prototype.hasOwnProperty.call(vars, k) ? '—' : m)));
}

function waMoney(v, cur) {
  const n = Number(v);
  const s = Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
  return s + (cur ? ' ' + cur : '');
}

const waDay = (v) => String(v || '').slice(0, 10);
const waCan = (user, k) => hasPerm(user, WA_PERM[k], user && user.permissions);

/** أنواع التنبيه المفعّلة (لها مستلم نشط واحد على الأقل). يُرجع null إن تعذّرت القراءة (لا جداول بعد) */
async function waActiveTypes(env) {
  try {
    const r = await env.DB.prepare('SELECT m.event_type AS event_type FROM wa_event_recipients m JOIN wa_recipients r ON r.id = m.recipient_id WHERE r.active = 1').all();
    return new Set((r.results || []).map((x) => x.event_type));
  } catch (e) {
    console.warn('wa: notification tables unavailable — events skipped');
    return null;
  }
}

/** يضيف بيانات التنبيهات الجديدة إلى دفعة الحفظ نفسها (ذرّية مع الحدث). يُرجع معرّفات ما سيُنشأ */
async function waQueueEvents(env, push, cands, user) {
  if (!cands.length) return [];
  const active = await waActiveTypes(env);
  if (!active) return [];
  const list = cands.filter((c) => active.has(c.type));
  if (!list.length) return [];
  const have = new Set();
  try {
    for (let i = 0; i < list.length; i += 50) {
      const chunk = list.slice(i, i + 50).map((c) => c.id);
      const r = await env.DB.prepare(`SELECT id FROM wa_events WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
      (r.results || []).forEach((x) => have.add(x.id));
    }
  } catch (e) { return []; }
  const t = now();
  const out = [];
  for (const c of list) {
    if (have.has(c.id)) continue;   // حدث سبق تسجيله (إعادة محاولة) — لا تكرار
    push('INSERT OR IGNORE INTO wa_events (id, type, order_id, order_number, ref_id, data, status, created_by, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      c.id, c.type, c.orderId || null, c.orderNumber ?? null, c.refId || null, JSON.stringify(c.vars || {}), 'pending', user.id, user.name || '', t);
    have.add(c.id);
    out.push({ id: c.id, type: c.type, order_id: c.orderId || null, ref_id: c.refId || null });
  }
  return out;
}

/** أحداث طلب واحد في المزامنة: جديد، تغيّر حالة، دفعات جديدة موجبة */
function waOrderEvents(prev, rec, number, cur, user, ts) {
  const out = [];
  const base = {
    order_number: number ?? '', customer_name: (rec.customer && rec.customer.name) || '',
    total: waMoney(rec.total, cur), employee: user.name || '',
  };
  if (!prev) {
    out.push({ id: 'order_created:' + rec.id, type: 'order_created', orderId: rec.id, orderNumber: number,
      vars: { ...base, status: WA_STATUS_LABELS[rec.status] || rec.status || '', date: waDay(rec.createdAt || ts) } });
  } else if (rec.status && prev.status !== undefined && String(prev.status || 'new') !== String(rec.status)) {
    out.push({ id: 'order_status:' + rec.id + ':' + (rec.updatedAt || ts) + ':' + rec.status, type: 'order_status', orderId: rec.id, orderNumber: number,
      vars: { ...base, old_status: WA_STATUS_LABELS[prev.status || 'new'] || prev.status, new_status: WA_STATUS_LABELS[rec.status] || rec.status, date: waDay(rec.updatedAt || ts) } });
  }
  const old = new Set(((prev && Array.isArray(prev.payments)) ? prev.payments : []).filter((p) => p && p.id).map((p) => String(p.id)));
  for (const p of (Array.isArray(rec.payments) ? rec.payments : [])) {
    if (!p || !p.id || p.legacy || old.has(String(p.id)) || !(Number(p.amount) > 0)) continue;   // الاسترداد (سالب) ليس استلاماً
    out.push({ id: 'payment_received:' + rec.id + ':' + p.id, type: 'payment_received', orderId: rec.id, orderNumber: number, refId: String(p.id),
      vars: { order_number: number ?? '', customer_name: base.customer_name, payment_amount: waMoney(p.amount, cur),
        payment_method: WA_PAY_METHODS[p.method] || p.method || '', date: waDay(p.at || ts), employee: p.by || user.name || '' } });
  }
  return out;
}

async function waRecipients(env) {
  const [r, m, links] = await Promise.all([
    env.DB.prepare('SELECT * FROM wa_recipients ORDER BY created_at').all(),
    env.DB.prepare('SELECT event_type, recipient_id FROM wa_event_recipients').all(),
    waUserLinks(env),
  ]);
  const ev = new Map();
  (m.results || []).forEach((x) => { if (!ev.has(x.recipient_id)) ev.set(x.recipient_id, []); ev.get(x.recipient_id).push(x.event_type); });
  const byRid = new Map(links.map((l) => [l.recipient_id, l.user_id]));
  let names = new Map();
  if (byRid.size) {
    const u = await env.DB.prepare('SELECT id, name FROM users').all().catch(() => ({ results: [] }));
    names = new Map((u.results || []).map((x) => [x.id, x.name]));
  }
  return (r.results || []).map((x) => ({ id: x.id, name: x.name, phone: x.phone, active: x.active === 1 || x.active === true,
    events: WA_TYPES.filter((t) => (ev.get(x.id) || []).includes(t)), created_at: x.created_at, updated_at: x.updated_at,
    // مستلم مرتبط بحساب مستخدم: رقمه يُدار أيضاً من نافذة تعديل المستخدم
    user: byRid.has(x.id) ? { id: byRid.get(x.id), name: names.get(byRid.get(x.id)) || '' } : null }));
}

/* ===== ربط المستلمين بالمستخدمين (الهجرة 006: جدول wa_recipient_users) =====
   مستلم واحد على الأكثر لكل مستخدم. الرقم والأحداث في صف المستلم نفسه (مصدر واحد للحقيقة)،
   فيستعمله الإرسال كأي مستلم آخر. القراءة مرنة: غياب الجدول (قاعدة لم تُحدَّث) = لا روابط. */
async function waUserLinks(env) {
  try { return (await env.DB.prepare('SELECT recipient_id, user_id FROM wa_recipient_users').all()).results || []; }
  catch (_) { return []; }
}

/** عبارات ربط رقم واتساب بمستخدم عند حفظه (تُنفَّذ في دفعة حفظ المستخدم نفسها — ذرّياً).
    wa غير مُرسل أو المنفّذ بلا notifications.whatsapp.manage: مزامنة الاسم وإيقاف التنبيهات عند تعطيل الحساب فقط. */
async function waUserLinkStmts(env, me, userId, userName, userActive, wa) {
  const links = await waUserLinks(env);
  const link = links.find((l) => l.user_id === userId) || null;
  const t = now();
  const nm = String(userName || '').replace(/\s+/g, ' ').trim().slice(0, WA_NAME_MAX);
  const st = [];
  const dropRecipient = (rid) => [
    env.DB.prepare('DELETE FROM wa_event_recipients WHERE recipient_id = ?').bind(rid),
    env.DB.prepare('DELETE FROM wa_recipient_users WHERE recipient_id = ?').bind(rid),
    env.DB.prepare('DELETE FROM wa_recipients WHERE id = ?').bind(rid),
  ];
  if (wa === undefined || wa === null || !waCan(me, 'manage')) {
    if (link && userId) {
      st.push(userActive
        ? env.DB.prepare('UPDATE wa_recipients SET name = ?, updated_at = ? WHERE id = ?').bind(nm, t, link.recipient_id)
        : env.DB.prepare('UPDATE wa_recipients SET name = ?, active = 0, updated_at = ? WHERE id = ?').bind(nm, t, link.recipient_id));
    }
    return st;
  }
  const raw = String((wa && wa.phone) || '').trim();
  if (!raw) { if (link) st.push(...dropRecipient(link.recipient_id)); return st; }
  const p = waNormalizePhone(raw);
  if (p.error) throw new HttpError(400, 'رقم واتساب: ' + p.error);
  const events = waCleanEvents(Array.isArray(wa.events) ? wa.events : []) || [];
  let rid = link ? link.recipient_id : null;
  const dup = await env.DB.prepare('SELECT id, name FROM wa_recipients WHERE phone = ?').bind(p.phone).first();
  if (dup && dup.id !== rid) {
    const owner = links.find((l) => l.recipient_id === dup.id);
    if (owner && owner.user_id !== userId) throw new HttpError(409, 'رقم واتساب مسجّل لمستخدم آخر («' + dup.name + '»)');
    // مستلم قائم بالرقم نفسه وغير مرتبط: يُربط بهذا المستخدم بدل إنشاء مستلم مكرر
    if (rid) st.push(...dropRecipient(rid));
    rid = dup.id;
    st.push(env.DB.prepare('INSERT INTO wa_recipient_users (recipient_id, user_id) VALUES (?, ?)').bind(rid, userId));
  }
  const active = userActive && wa.active !== false ? 1 : 0;
  if (!rid) {
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM wa_recipients').first();
    if (Number(n && n.n) >= WA_MAX_RECIPIENTS) throw new HttpError(400, 'وصلت قائمة مستلمي واتساب إلى الحد الأقصى (' + WA_MAX_RECIPIENTS + ') — احذف مستلماً أولاً');
    rid = uid();
    st.push(env.DB.prepare('INSERT INTO wa_recipients (id, name, phone, active, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(rid, nm, p.phone, active, me.id, t, t));
    st.push(env.DB.prepare('INSERT INTO wa_recipient_users (recipient_id, user_id) VALUES (?, ?)').bind(rid, userId));
  } else {
    st.push(env.DB.prepare('UPDATE wa_recipients SET name = ?, phone = ?, active = ?, updated_at = ? WHERE id = ?').bind(nm, p.phone, active, t, rid));
  }
  st.push(env.DB.prepare('DELETE FROM wa_event_recipients WHERE recipient_id = ?').bind(rid));
  events.forEach((ev) => st.push(env.DB.prepare('INSERT OR IGNORE INTO wa_event_recipients (event_type, recipient_id) VALUES (?, ?)').bind(ev, rid)));
  return st;
}

/** رقم واتساب لكل مستخدم مرتبط — يُرفق بقائمة المستخدمين لمن يملك صلاحية عرض الإشعارات فقط */
async function waUsersInfo(env) {
  const links = await waUserLinks(env);
  if (!links.length) return new Map();
  const [r, m] = await Promise.all([
    env.DB.prepare('SELECT id, phone, active FROM wa_recipients').all(),
    env.DB.prepare('SELECT event_type, recipient_id FROM wa_event_recipients').all(),
  ]);
  const rows = new Map((r.results || []).map((x) => [x.id, x]));
  const out = new Map();
  links.forEach((l) => {
    const x = rows.get(l.recipient_id);
    if (!x) return;
    const ev = (m.results || []).filter((e) => e.recipient_id === x.id).map((e) => e.event_type);
    out.set(l.user_id, { recipientId: x.id, phone: x.phone, active: x.active === 1 || x.active === true, events: WA_TYPES.filter((t) => ev.includes(t)) });
  });
  return out;
}

async function waState(env, user) {
  requireAnyPerm(user, Object.values(WA_PERM));
  const [recipients, tpl] = await Promise.all([waRecipients(env), env.DB.prepare('SELECT * FROM wa_templates').all()]);
  const custom = new Map((tpl.results || []).map((x) => [x.event_type, x]));
  return {
    ok: true,
    max: WA_MAX_RECIPIENTS, msgMax: WA_MSG_MAX,
    can: { view: waCan(user, 'view'), manage: waCan(user, 'manage'), send: waCan(user, 'send') },
    recipients,
    templates: Object.fromEntries(WA_TYPES.map((t) => [t, {
      body: custom.has(t) ? custom.get(t).body : WA_DEFAULT_TEMPLATES[t],
      isDefault: !custom.has(t), defaultBody: WA_DEFAULT_TEMPLATES[t], vars: WA_VARS[t],
      recipients: recipients.filter((r) => r.events.includes(t)).map((r) => r.id),
    }])),
  };
}

function waCleanEvents(v) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((t) => !WA_TYPES.includes(t))) throw new HttpError(400, 'نوع تنبيه غير معروف');
  return [...new Set(v)];
}

async function waCleanRecipient(env, b, selfId) {
  const name = String((b && b.name) || '').replace(/\s+/g, ' ').trim();
  if (!name) throw new HttpError(400, 'اسم المستلم مطلوب');
  if (name.length > WA_NAME_MAX) throw new HttpError(400, 'اسم المستلم أطول من ' + WA_NAME_MAX + ' حرفاً');
  const p = waNormalizePhone(b && b.phone);
  if (p.error) throw new HttpError(400, p.error);
  const dup = await env.DB.prepare('SELECT id, name FROM wa_recipients WHERE phone = ?').bind(p.phone).first();
  if (dup && dup.id !== selfId) throw new HttpError(409, 'الرقم مسجّل مسبقاً للمستلم «' + dup.name + '»');
  return { name, phone: p.phone };
}

/* أخطاء القاعدة عند إضافة/تعديل مستلم. الحد أولاً: رسالة مشغّل الحد في D1 تحمل أيضاً «SQLITE_CONSTRAINT»
   (مثل «D1_ERROR: wa_recipients limit 20: SQLITE_CONSTRAINT») فكانت تُقرأ تكراراً. والتكرار فقط بـ UNIQUE على phone. */
function waDupErr(e) {
  const m = String((e && e.message) || '');
  if (/wa_recipients limit 20/.test(m)) throw new HttpError(400, 'وصلت إلى الحد الأقصى (' + WA_MAX_RECIPIENTS + ' مستلماً) — احذف مستلماً أولاً');
  if (/UNIQUE constraint failed:\s*wa_recipients\.phone/i.test(m)) throw new HttpError(409, 'الرقم مسجّل مسبقاً');
  throw e;
}

async function waAddRecipient(env, user, b) {
  requirePerm(user, WA_PERM.manage);
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM wa_recipients').first();
  if (Number(n && n.n) >= WA_MAX_RECIPIENTS) throw new HttpError(400, 'وصلت إلى الحد الأقصى (' + WA_MAX_RECIPIENTS + ' مستلماً) — احذف مستلماً أولاً');
  const f = await waCleanRecipient(env, b, null);
  const events = waCleanEvents(b.events) || [];
  const id = uid(), t = now();
  const active = b.active === false || b.active === 0 ? 0 : 1;
  const st = [env.DB.prepare('INSERT INTO wa_recipients (id, name, phone, active, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, f.name, f.phone, active, user.id, t, t)];
  events.forEach((ev) => st.push(env.DB.prepare('INSERT OR IGNORE INTO wa_event_recipients (event_type, recipient_id) VALUES (?, ?)').bind(ev, id)));
  await env.DB.batch(st).catch(waDupErr);
  return { ok: true, recipient: { id, name: f.name, phone: f.phone, active: !!active, events } };
}

async function waUpdateRecipient(env, user, id, b) {
  requirePerm(user, WA_PERM.manage);
  const row = await env.DB.prepare('SELECT * FROM wa_recipients WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'المستلم غير موجود');
  // الرقم المخزّن دولي بلا + — يُعاد التحقق منه بصيغته الدولية لا كرقم محلي
  const f = await waCleanRecipient(env, { name: b.name !== undefined ? b.name : row.name, phone: b.phone !== undefined ? b.phone : '+' + row.phone }, id);
  const events = waCleanEvents(b.events);
  const active = b.active === undefined ? (row.active ? 1 : 0) : (b.active === false || b.active === 0 ? 0 : 1);
  const t = now();
  const st = [env.DB.prepare('UPDATE wa_recipients SET name = ?, phone = ?, active = ?, updated_at = ? WHERE id = ?').bind(f.name, f.phone, active, t, id)];
  if (events) {
    st.push(env.DB.prepare('DELETE FROM wa_event_recipients WHERE recipient_id = ?').bind(id));
    events.forEach((ev) => st.push(env.DB.prepare('INSERT OR IGNORE INTO wa_event_recipients (event_type, recipient_id) VALUES (?, ?)').bind(ev, id)));
  }
  await env.DB.batch(st).catch(waDupErr);
  return { ok: true };
}

async function waDeleteRecipient(env, user, id) {
  requirePerm(user, WA_PERM.manage);
  const row = await env.DB.prepare('SELECT id FROM wa_recipients WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'المستلم غير موجود');
  // السجل يحتفظ بالاسم والرقم نصّاً (لا يُحذف تاريخ الإرسال مع المستلم)
  const unlink = (await waUserLinks(env)).some((l) => l.recipient_id === id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM wa_event_recipients WHERE recipient_id = ?').bind(id),
    ...(unlink ? [env.DB.prepare('DELETE FROM wa_recipient_users WHERE recipient_id = ?').bind(id)] : []),
    env.DB.prepare('DELETE FROM wa_recipients WHERE id = ?').bind(id),
  ]);
  return { ok: true };
}

async function waSaveTemplate(env, user, type, b) {
  requirePerm(user, WA_PERM.manage);
  if (!WA_TYPES.includes(type)) throw new HttpError(404, 'نوع تنبيه غير معروف');
  const st = [];
  const t = now();
  if (b.reset === true) st.push(env.DB.prepare('DELETE FROM wa_templates WHERE event_type = ?').bind(type));
  else if (b.body !== undefined) {
    const body = waCleanText(b.body).trim();
    if (!body) throw new HttpError(400, 'نص القالب مطلوب');
    if (body.length > WA_MSG_MAX) throw new HttpError(400, 'نص القالب أطول من ' + WA_MSG_MAX + ' حرف');
    st.push(env.DB.prepare('INSERT INTO wa_templates (event_type, body, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(event_type) DO UPDATE SET body = excluded.body, updated_by = excluded.updated_by, updated_at = excluded.updated_at').bind(type, body, user.id, t));
  }
  if (b.recipients !== undefined) {
    if (!Array.isArray(b.recipients) || b.recipients.length > WA_MAX_RECIPIENTS || b.recipients.some((x) => typeof x !== 'string')) throw new HttpError(400, 'قائمة المستلمين غير صالحة');
    const ids = [...new Set(b.recipients)];
    if (ids.length) {
      const r = await env.DB.prepare(`SELECT id FROM wa_recipients WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
      if ((r.results || []).length !== ids.length) throw new HttpError(400, 'مستلم غير موجود في القائمة');
    }
    st.push(env.DB.prepare('DELETE FROM wa_event_recipients WHERE event_type = ?').bind(type));
    ids.forEach((id) => st.push(env.DB.prepare('INSERT OR IGNORE INTO wa_event_recipients (event_type, recipient_id) VALUES (?, ?)').bind(type, id)));
  }
  if (st.length) await env.DB.batch(st);
  return { ok: true };
}

/* الخصوصية: صلاحيات واتساب تسمح باستعمال الخدمة فقط، ولا تكشف أي بيانات تجارية.
   التنبيه (ورقم طلبه واسم عميله ومبالغه) لا يُعرض ولا يُستعمل إلا لمن يرى سجله الأصلي بصلاحياته العادية:
     - أحداث الطلب (جديد/دفعة/حالة): orders.view_all، أو orders.view_own لطلبه هو (المالك من عمود orders.created_by)
     - المصروف: expenses.view_all، أو expenses.view_own لمصروفه هو — ورقم الطلب المرتبط به يُحذف إن لم يرَ الطلب
   الطلب أو المصروف المحذوف لا يراه إلا صاحب ‎_all. الفحص في الخادم عند كل قراءة (لا وقت الحدث)، فسحب صلاحية
   أو نقل ملكية يسري فوراً. يُرجع دالة: (حدث) ← 'full' | 'no-order' (مصروف بلا رقم طلبه) | null (محجوب). */
const WA_IN_CHUNK = 90;

async function waVisibility(env, user, list) {
  const P = (p) => hasPerm(user, p, user.permissions);
  const orderIds = [...new Set(list.map((e) => e.order_id).filter(Boolean))];
  const expIds = [...new Set(list.filter((e) => e.type === 'expense_created' && e.ref_id).map((e) => e.ref_id))];
  const owners = new Map(), expOwners = new Map();
  for (let i = 0; i < orderIds.length; i += WA_IN_CHUNK) {
    const c = orderIds.slice(i, i + WA_IN_CHUNK);
    ((await env.DB.prepare(`SELECT id, created_by FROM orders WHERE id IN (${c.map(() => '?').join(',')})`).bind(...c).all()).results || []).forEach((r) => owners.set(r.id, r.created_by));
  }
  for (let i = 0; i < expIds.length; i += WA_IN_CHUNK) {
    const c = expIds.slice(i, i + WA_IN_CHUNK);
    ((await env.DB.prepare(`SELECT id, created_by FROM expenses WHERE id IN (${c.map(() => '?').join(',')})`).bind(...c).all()).results || []).forEach((r) => expOwners.set(r.id, r.created_by));
  }
  const canOrder = (oid) => !!oid && (P('orders.view_all') || (owners.has(oid) && owners.get(oid) === user.id && P('orders.view_own')));
  return (e) => {
    if (!e) return null;
    if (e.type === 'expense_created') {
      const can = P('expenses.view_all') || (expOwners.has(e.ref_id) && expOwners.get(e.ref_id) === user.id && P('expenses.view_own'));
      if (!can) return null;
      return !e.order_id || canOrder(e.order_id) ? 'full' : 'no-order';
    }
    return canOrder(e.order_id) ? 'full' : null;
  };
}

/** نسخة التنبيه كما تصل المستخدم: الحد الأدنى — بلا أي حقل لا يراه */
function waRedact(e, level) {
  if (level !== 'no-order') return e;
  const vars = { ...e.vars };
  delete vars.order_number;
  return { ...e, order_id: null, order_number: null, vars };
}

/** التنبيهات الجديدة التي يراها المستخدم (لعرض «إرسال تنبيه» بعد الحفظ) */
async function waVisibleNew(env, user, list) {
  if (!list.length || !waCan(user, 'send')) return [];
  const vis = await waVisibility(env, user, list);
  return list.filter((e) => vis(e)).map((e) => ({ id: e.id, type: e.type }));
}

function waEventOut(r) {
  return { id: r.id, type: r.type, order_id: r.order_id || null, order_number: r.order_number ?? null, ref_id: r.ref_id || null,
    vars: safeParse(r.data, {}) || {}, status: r.status, created_by_name: r.created_by_name || '', created_at: r.created_at,
    handled_at: r.handled_at || null };
}

/* ع-1: عدد الاستعلامات ثابت لا يتبع عدد الجلسات — التنبيهات (1) + الجلسات (1) + عدّادات سجلاتها مجمّعة (1)
   + أحداثها (1) + فحص الرؤية مجمّعاً (≤ 2 لكل 50 طلباً/مصروفاً). والتصفية بالصلاحية داخل SQL قبل LIMIT،
   فلا تختفي تنبيهات المستخدم بسبب كثرة تنبيهات غيره. */
const WA_EVENTS_LIMIT = 200;
const WA_OPEN_SENDS_LIMIT = 20;

function waEventsScopeSql(user) {
  const P = (p) => hasPerm(user, p, user.permissions) ? 1 : 0;
  return {
    sql: `((e.type != 'expense_created' AND (? = 1 OR (? = 1 AND o.created_by = ?)))
       OR (e.type = 'expense_created' AND (? = 1 OR (? = 1 AND x.created_by = ?))))`,
    args: [P('orders.view_all'), P('orders.view_own'), user.id, P('expenses.view_all'), P('expenses.view_own'), user.id],
  };
}

async function waListEvents(env, user, query) {
  requireAnyPerm(user, [WA_PERM.view, WA_PERM.send]);
  const pending = String(query.get('status') || '') === 'pending';
  const scope = waEventsScopeSql(user);
  const r = await env.DB.prepare(`SELECT e.* FROM wa_events e
      LEFT JOIN orders o ON o.id = e.order_id
      LEFT JOIN expenses x ON x.id = e.ref_id AND e.type = 'expense_created'
      WHERE ${pending ? "e.status = 'pending' AND " : ''}${scope.sql}
      ORDER BY e.created_at DESC LIMIT ${WA_EVENTS_LIMIT}`).bind(...scope.args).all();
  const list = r.results || [];
  // الجلسات غير المكتملة: مصفّاة بصاحبها في SQL قبل الحد (المالك يرى الجميع)
  let sends = [];
  if (waCan(user, 'send')) {
    const sq = waIsOwner(user)
      ? env.DB.prepare(`SELECT * FROM wa_sends WHERE status != 'finished' ORDER BY created_at DESC LIMIT ${WA_OPEN_SENDS_LIMIT}`)
      : env.DB.prepare(`SELECT * FROM wa_sends WHERE status != 'finished' AND created_by = ? ORDER BY created_at DESC LIMIT ${WA_OPEN_SENDS_LIMIT}`).bind(user.id);
    sends = (await sq.all()).results || [];
  }
  const sendIds = sends.map((x) => x.id);
  const counts = new Map();
  const sendEvents = new Map();
  if (sendIds.length) {
    const ph = sendIds.map(() => '?').join(',');
    ((await env.DB.prepare(`SELECT send_id, COUNT(*) AS total, SUM(CASE WHEN status IN ('confirmed', 'skipped', 'failed') THEN 1 ELSE 0 END) AS handled FROM wa_log WHERE send_id IN (${ph}) GROUP BY send_id`).bind(...sendIds).all()).results || [])
      .forEach((c) => counts.set(c.send_id, c));
    const evIds = [...new Set(sends.map((x) => x.event_id).filter(Boolean))];
    if (evIds.length) ((await env.DB.prepare(`SELECT * FROM wa_events WHERE id IN (${evIds.map(() => '?').join(',')})`).bind(...evIds).all()).results || []).forEach((e) => sendEvents.set(e.id, e));
  }
  // فحص الرؤية مرة واحدة لكل ما سيُعرض (تنبيهات القائمة + أحداث الجلسات) — دفاع ثانٍ فوق تصفية SQL
  const vis = await waVisibility(env, user, list.concat([...sendEvents.values()]));
  const out = { ok: true, events: list.map((e) => { const lv = vis(e); return lv ? waRedact(waEventOut(e), lv) : null; }).filter(Boolean), openSends: [] };
  for (const x of sends) {
    const lv = waSendAccess(user, x, x.event_id ? sendEvents.get(x.event_id) || null : null, vis);
    if (!lv) continue;                                         // جلسة لم يعد يملك رؤية بياناتها: لا تُعرض للاستئناف
    const c = counts.get(x.id) || { total: 0, handled: 0 };
    out.openSends.push({ id: x.id, event_type: x.event_type, order_number: lv === 'full' ? (x.order_number ?? null) : null, status: x.status, created_at: x.created_at,
      created_by_name: x.created_by_name || '', total: Number(c.total) || 0, handled: Number(c.handled) || 0 });
  }
  return out;
}

async function waSetEvent(env, user, id, b) {
  requirePerm(user, WA_PERM.send);
  const st = String((b && b.status) || '');
  if (!['done', 'dismissed', 'pending'].includes(st)) throw new HttpError(400, 'حالة غير صالحة');
  const row = await env.DB.prepare('SELECT * FROM wa_events WHERE id = ?').bind(id).first();
  if (!row || !(await waVisibility(env, user, [row]))(row)) throw new HttpError(404, 'التنبيه غير موجود');
  await env.DB.prepare('UPDATE wa_events SET status = ?, handled_by = ?, handled_at = ? WHERE id = ?').bind(st, user.id, now(), id).run();
  return { ok: true };
}

/** تجاهل تنبيهات متعددة دفعة واحدة (تراكمت تنبيهات أيام سابقة): نفس صلاحية التجاهل الفردي ونفس فحص الرؤية،
    ويمس المعلّق فقط — ما عولج أو أُرسل لا يتغير */
const WA_BULK_MAX = 300;
async function waDismissEvents(env, user, b) {
  requirePerm(user, WA_PERM.send);
  const ids = [...new Set((Array.isArray(b && b.ids) ? b.ids : []).map((x) => String(x || '')).filter(Boolean))];
  if (!ids.length) throw new HttpError(400, 'لا توجد تنبيهات محددة');
  if (ids.length > WA_BULK_MAX) throw new HttpError(400, `الحد ${WA_BULK_MAX} تنبيه في المرة`);
  const rows = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    rows.push(...(((await env.DB.prepare(`SELECT * FROM wa_events WHERE id IN (${chunk.map(() => '?').join(',')}) AND status = 'pending'`).bind(...chunk).all()).results) || []));
  }
  const vis = await waVisibility(env, user, rows);
  const ok = rows.filter((r) => vis(r)).map((r) => r.id);
  const t = now();
  for (let i = 0; i < ok.length; i += 50) {
    const chunk = ok.slice(i, i + 50);
    await env.DB.prepare(`UPDATE wa_events SET status = 'dismissed', handled_by = ?, handled_at = ? WHERE status = 'pending' AND id IN (${chunk.map(() => '?').join(',')})`).bind(user.id, t, ...chunk).run();
  }
  return { ok: true, dismissed: ok.length };
}

/* ---------------- عرض كلمة المرور لمالك النظام (بموافقة صريحة منه، 2026-12-09) ----------------
   الدخول يُتحقق منه بالبصمة password_hash كما هو (لا يتغير). بجانبها نسخة مشفّرة AES-GCM قابلة للفك
   في user_password_view، مفتاحها سرّ الـ Worker ‏PASSWORD_VIEW_KEY (32 حرفاً فأكثر) — ليس في القاعدة.
   تُحفظ عند تعيين كلمة مرور أو تغييرها، وعند أول دخول ناجح (فتظهر كلمات المرور الحالية بعد دخول صاحبها).
   يقرؤها مالك النظام وحده عبر GET /api/users/:id/password ويُسجَّل كل عرض. أي خطأ هنا لا يمس الدخول. */
const PWV_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS user_password_view (user_id TEXT PRIMARY KEY, enc TEXT NOT NULL, updated_at TEXT NOT NULL)';
const pwvReady = new WeakSet();
async function ensurePwv(env) {
  if (pwvReady.has(env.DB)) return;
  await env.DB.prepare(PWV_TABLE_SQL).run().catch(ignoreExistsObject);
  pwvReady.add(env.DB);
}
const pwvKeys = new Map();
async function pwvKey(env) {
  const raw = String((env && env.PASSWORD_VIEW_KEY) || '').trim();
  if (raw.length < 32) return null;
  if (!pwvKeys.has(raw)) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('majlis-pwv:' + raw));
    pwvKeys.set(raw, await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']));
  }
  return pwvKeys.get(raw);
}
async function pwvEncrypt(key, plain) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain)));
  return 'v1:' + b64(iv) + ':' + b64(ct);
}
async function pwvDecrypt(key, enc) {
  const p = String(enc || '').split(':');
  if (p.length !== 3 || p[0] !== 'v1') return null;
  try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(p[1]) }, key, unb64(p[2]))); } catch (_) { return null; }
}
/** يحفظ (أو يحدّث) النسخة المشفّرة؛ onlyIfChanged: عند الدخول لا يُكتب إلا إن غابت أو اختلفت */
async function pwvSave(env, userId, password, onlyIfChanged) {
  try {
    const key = await pwvKey(env);
    if (!key || !userId || !password) return;
    await ensurePwv(env);
    if (onlyIfChanged) {
      const row = await env.DB.prepare('SELECT enc FROM user_password_view WHERE user_id = ?').bind(userId).first();
      if (row && (await pwvDecrypt(key, row.enc)) === password) return;
    }
    await env.DB.prepare('INSERT INTO user_password_view (user_id, enc, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET enc = excluded.enc, updated_at = excluded.updated_at')
      .bind(userId, await pwvEncrypt(key, password), now()).run();
  } catch (_) { /* لا يعطّل الدخول ولا حفظ المستخدم أبداً */ }
}
async function pwvDelete(env, userId) {
  try { await ensurePwv(env); await env.DB.prepare('DELETE FROM user_password_view WHERE user_id = ?').bind(userId).run(); } catch (_) { /* */ }
}
async function viewUserPassword(env, me, id) {
  if (!(me && me.isOwner === true)) throw new HttpError(403, 'عرض كلمات المرور لمالك النظام وحده');
  const u = await env.DB.prepare('SELECT id, name, username FROM users WHERE id = ?').bind(id).first();
  if (!u) throw new HttpError(404, 'المستخدم غير موجود');
  const key = await pwvKey(env);
  if (!key) return { ok: true, available: false, reason: 'no_key' };
  await ensurePwv(env);
  const row = await env.DB.prepare('SELECT enc, updated_at FROM user_password_view WHERE user_id = ?').bind(id).first();
  const pw = row ? await pwvDecrypt(key, row.enc) : null;
  const t = now();
  const ev = { id: uid(), at: t, action: 'password-view', userId: me.id, userName: me.name, details: [`عرض كلمة مرور المستخدم «${u.name || u.username}»${pw ? '' : ' (غير متاحة)'}`] };
  await env.DB.prepare('INSERT INTO activity (id, at, data) VALUES (?, ?, ?)').bind(ev.id, t, JSON.stringify(ev)).run();
  return pw ? { ok: true, available: true, password: pw, updatedAt: row.updated_at } : { ok: true, available: false, reason: row ? 'undecryptable' : 'not_saved' };
}

const waIsOwner = (user) => hasPerm(user, 'admin.core', user && user.permissions);

/** جلسة الإرسال (ورسالتها التي قد تحمل أسماء ومبالغ) لمن بدأها وحده — أو لمالك النظام.
    صلاحية «إدارة الخدمة» لا تفتح رسائل غيرك: الإدارة للمستلمين والقوالب لا للبيانات. */
function waOwnSend(user, s) {
  if (s.created_by !== user.id && !waIsOwner(user)) throw new HttpError(403, 'جلسة الإرسال هذه لمستخدم آخر');
}

/* م-2: الوصول لجلسة إرسال يُحسب الآن لا وقت إنشائها. جلسة مرتبطة بحدث تتطلب أن يرى المستخدم سجله الأصلي
   الآن بالمستوى نفسه: نُقلت ملكية الطلب أو سُحبت صلاحية العرض ← لا رسالة ولا رقم طلب ولا متابعة.
   (رسالة الجلسة قد تحمل بيانات الحدث، فلا يكفي حجب الرقم.) الجلسة بلا حدث نصّ كتبه صاحبها بنفسه.
   حدث محذوف = لا وصول إلا للمالك. يُرجع: 'full' | 'no-order' | null */
function waSendAccess(user, s, ev, vis) {
  if (s.created_by !== user.id && !waIsOwner(user)) return null;
  if (!s.event_id) return 'full';
  if (!ev) return waIsOwner(user) ? 'full' : null;
  const lv = vis(ev);
  if (!lv) return null;
  if (lv === 'no-order' && s.order_number != null) return null;    // أُنشئت برقم طلب لم يعد يراه
  return lv;
}

/** يحمّل الجلسة وحدثها ويفرض الوصول الحالي (403 دون كشف أي بيانات) */
async function waLoadSend(env, user, id) {
  const s = await env.DB.prepare('SELECT * FROM wa_sends WHERE id = ?').bind(id).first();
  if (!s) throw new HttpError(404, 'جلسة الإرسال غير موجودة');
  waOwnSend(user, s);
  const ev = s.event_id ? await env.DB.prepare('SELECT * FROM wa_events WHERE id = ?').bind(s.event_id).first() : null;
  const lv = waSendAccess(user, s, ev, await waVisibility(env, user, ev ? [ev] : []));
  if (!lv) throw new HttpError(403, 'لم تعد تملك صلاحية عرض بيانات هذا التنبيه — لا يمكن متابعة الجلسة');
  return s;
}

function waItemOut(x, message) {
  return { id: x.id, seq: x.seq, recipient_id: x.recipient_id, name: x.recipient_name, phone: x.phone, status: x.status,
    opened_at: x.opened_at || null, confirmed_at: x.confirmed_at || null, updated_at: x.updated_at, link: waLink(x.phone, message) };
}

async function waGetSend(env, user, id) {
  requirePerm(user, WA_PERM.send);
  const s = await waLoadSend(env, user, id);
  const items = ((await env.DB.prepare('SELECT * FROM wa_log WHERE send_id = ?').bind(id).all()).results || []).sort((a, b) => a.seq - b.seq);
  return { ok: true, send: { id: s.id, event_id: s.event_id, event_type: s.event_type, order_number: s.order_number ?? null, message: s.message,
    status: s.status, created_at: s.created_at, created_by_name: s.created_by_name || '' }, items: items.map((x) => waItemOut(x, s.message)) };
}

async function waStartSend(env, user, b) {
  requirePerm(user, WA_PERM.send);
  const type = String((b && b.type) || '');
  if (!WA_TYPES.includes(type)) throw new HttpError(400, 'اختر نوع التنبيه');
  let ev = null;
  if (b.eventId) {
    ev = await env.DB.prepare('SELECT * FROM wa_events WHERE id = ?').bind(String(b.eventId)).first();
    // حدث لا يرى المستخدم سجله الأصلي = كأنه غير موجود (لا كشف لوجوده ولا لبياناته)
    if (!ev || !(await waVisibility(env, user, [ev]))(ev)) throw new HttpError(404, 'التنبيه غير موجود');
    if (ev.type !== type) throw new HttpError(400, 'نوع التنبيه لا يطابق الحدث');
  }
  const message = waCleanText(b.message).trim();
  if (!message) throw new HttpError(400, 'نص الرسالة فارغ');
  if (message.length > WA_MSG_MAX) throw new HttpError(400, 'الرسالة أطول من ' + WA_MSG_MAX + ' حرف — اختصرها');
  const ids = Array.isArray(b.recipientIds) ? [...new Set(b.recipientIds.filter((x) => typeof x === 'string'))] : [];
  if (!ids.length) throw new HttpError(400, 'اختر مستلماً واحداً على الأقل');
  if (ids.length > WA_MAX_RECIPIENTS) throw new HttpError(400, 'عدد المستلمين أكبر من الحد');
  const r = await env.DB.prepare(`SELECT * FROM wa_recipients WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
  const byId = new Map((r.results || []).map((x) => [x.id, x]));
  if (byId.size !== ids.length) throw new HttpError(400, 'مستلم غير موجود — حدّث الصفحة');
  if ([...byId.values()].some((x) => !(x.active === 1 || x.active === true))) throw new HttpError(400, 'لا يمكن الإرسال لمستلم معطّل');
  const sid = uid(), t = now();
  const st = [env.DB.prepare('INSERT INTO wa_sends (id, event_id, event_type, order_number, message, status, created_by, created_by_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(sid, ev ? ev.id : null, type, ev && (await waVisibility(env, user, [ev]))(ev) === 'full' ? (ev.order_number ?? null) : null, message, 'active', user.id, user.name || '', t, t)];
  ids.forEach((id, i) => {
    const x = byId.get(id);
    st.push(env.DB.prepare('INSERT INTO wa_log (id, send_id, seq, recipient_id, recipient_name, phone, status, updated_by, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(sid + '-' + (i + 1), sid, i + 1, x.id, x.name, x.phone, 'ready', user.id, t, t));
  });
  await env.DB.batch(st);
  return waGetSend(env, user, sid);
}

async function waSetSend(env, user, id, b) {
  requirePerm(user, WA_PERM.send);
  const s = await waLoadSend(env, user, id);
  const st = String((b && b.status) || '');
  if (!['active', 'paused'].includes(st)) throw new HttpError(400, 'حالة غير صالحة');
  if (s.status === 'finished') throw new HttpError(409, 'انتهت جلسة الإرسال');
  const r = await env.DB.prepare("UPDATE wa_sends SET status = ?, updated_at = ? WHERE id = ? AND status != 'finished'").bind(st, now(), id).run();
  if (!(r && r.meta && r.meta.changes === 1)) throw new HttpError(409, 'انتهت جلسة الإرسال');
  return { ok: true };
}

async function waSetLog(env, user, id, b) {
  requirePerm(user, WA_PERM.send);
  const row = await env.DB.prepare('SELECT * FROM wa_log WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'السطر غير موجود');
  const s = await waLoadSend(env, user, row.send_id);
  if (s.status === 'finished') throw new HttpError(409, 'انتهت جلسة الإرسال');
  const next = String((b && b.status) || '');
  if (!WA_LOG_STATUSES.includes(next) || next === 'ready') throw new HttpError(400, 'حالة غير صالحة');
  if (!(WA_TRANSITIONS[row.status] || []).includes(next)) {
    throw new HttpError(409, next === 'confirmed' ? 'لا يمكن تأكيد الإرسال قبل فتح محادثة واتساب' : 'لا يمكن تغيير حالة هذا المستلم');
  }
  const t = now();
  /* م-1: تحديث مشروط بالحالة التي فُحص عليها الانتقال (وبأن الجلسة لم تنتهِ): من طلبين متزامنين على المستلم نفسه
     (تأكيد ‖ تخطٍّ) يتغيّر صف واحد فقط، والثاني يجد الحالة تغيّرت فيُرفض 409 — لا ينجح الاثنان أبداً. */
  const u = await env.DB.prepare("UPDATE wa_log SET status = ?, opened_at = ?, confirmed_at = ?, updated_by = ?, updated_at = ? WHERE id = ? AND status = ? AND EXISTS (SELECT 1 FROM wa_sends WHERE id = ? AND status != 'finished')")
    .bind(next, next === 'opened' ? t : (row.opened_at || null), next === 'confirmed' ? t : null, user.id, t, id, row.status, row.send_id).run();
  if (!(u && u.meta && u.meta.changes === 1)) throw new HttpError(409, 'تغيّرت حالة هذا المستلم أو انتهت الجلسة — حدّث الصفحة');
  // اكتمال الجلسة: كل مستلم أُكّد أو تُخطّي أو فشل ← تُغلق مرة واحدة فقط (التحديث مشروط بأنها لم تنتهِ)
  const items = (await env.DB.prepare('SELECT id, status FROM wa_log WHERE send_id = ?').bind(row.send_id).all()).results || [];
  const allFinal = items.length > 0 && items.every((x) => ['confirmed', 'skipped', 'failed'].includes(x.status));
  let finished = false;
  if (allFinal) {
    const f = await env.DB.prepare("UPDATE wa_sends SET status = 'finished', updated_at = ? WHERE id = ? AND status != 'finished'").bind(t, row.send_id).run();
    finished = !!(f && f.meta && f.meta.changes === 1);
    if (finished && s.event_id) await env.DB.prepare("UPDATE wa_events SET status = 'done', handled_by = ?, handled_at = ? WHERE id = ? AND status = 'pending'").bind(user.id, t, s.event_id).run();
  }
  return { ok: true, status: next, finished };
}

async function waListLog(env, user) {
  requirePerm(user, WA_PERM.view);
  // كل سطر مع جلسته في استعلام واحد (كان سطراً لجلسة خارج آخر 500 جلسة يفقد نوعه)
  const l = await env.DB.prepare(`SELECT l.*, s.event_id AS s_event_id, s.event_type AS s_event_type, s.order_number AS s_order_number, s.created_by_name AS s_by
      FROM wa_log l JOIN wa_sends s ON s.id = l.send_id ORDER BY l.created_at DESC, l.seq LIMIT 500`).all();
  const sends = new Map((l.results || []).map((x) => [x.send_id, { event_id: x.s_event_id, event_type: x.s_event_type, order_number: x.s_order_number, created_by_name: x.s_by }]));
  const evIds = [...new Set([...sends.values()].map((x) => x.event_id).filter(Boolean))];
  const evs = new Map();
  for (let i = 0; i < evIds.length; i += WA_IN_CHUNK) {
    const c = evIds.slice(i, i + WA_IN_CHUNK);
    ((await env.DB.prepare(`SELECT * FROM wa_events WHERE id IN (${c.map(() => '?').join(',')})`).bind(...c).all()).results || []).forEach((e) => evs.set(e.id, e));
  }
  const vis = await waVisibility(env, user, [...evs.values()]);
  const orderOk = (sd) => !!sd.event_id && evs.has(sd.event_id) && vis(evs.get(sd.event_id)) === 'full';
  const rows = (l.results || []).slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || a.seq - b.seq).slice(0, 500);
  return { ok: true, log: rows.map((x) => {
    const sd = sends.get(x.send_id) || {};
    return { id: x.id, send_id: x.send_id, seq: x.seq, event_type: sd.event_type || null, order_number: orderOk(sd) ? (sd.order_number ?? null) : null,
      name: x.recipient_name, phone: x.phone, status: x.status, opened_at: x.opened_at || null, confirmed_at: x.confirmed_at || null,
      created_at: x.created_at, updated_at: x.updated_at, by: sd.created_by_name || '' };
  }) };
}

/* ------------------------------ دوال مساعدة لحساب التكاليف والإيرادات ------------------------------ */

function computeOrderCost(d) {
  let cost = 0;
  if (d && d.costs && typeof d.costs === 'object') {
    for (const k of Object.keys(d.costs)) {
      const v = Number(d.costs[k] || 0);
      if (Number.isFinite(v)) cost += v;
    }
  }
  if (d && Array.isArray(d.extraCosts)) {
    for (const e of d.extraCosts) {
      const v = Number(e && e.amount || 0);
      if (Number.isFinite(v)) cost += v;
    }
  }
  if (d && Array.isArray(d.manualRows)) {
    for (const m of d.manualRows) {
      const v = Number(m && m.cost || 0);
      if (Number.isFinite(v)) cost += v;
    }
  }
  // أعمال الموردين والمصانع: مبلغ الاتفاق قبل الضريبة
  if (d && Array.isArray(d.vendorJobs)) {
    for (const j of d.vendorJobs) {
      const v = Number(j && j.amount || 0);
      if (Number.isFinite(v)) cost += j && j.vat ? v / 1.15 : v;
    }
  }
  // أتعاب ومشاوير الموظفين المرتبطة بالطلب (يكتبها الخادم وحده من staff_dues — مصروفة أو لا)
  if (d && Array.isArray(d.staffDues)) {
    for (const x of d.staffDues) {
      const v = Number(x && x.amount || 0);
      if (Number.isFinite(v)) cost += v;
    }
  }
  return cost;
}

function orderRevenueFromData(d) {
  if (!d) return 0;
  if (d.subtotal !== undefined && d.subtotal !== null) {
    return Number(d.subtotal) - Number(d.discount || 0);
  }
  if (d.total !== undefined && d.total !== null) {
    const rate = (d.vat && d.vat.enabled) ? Number(d.vat.rate || 0) : 0;
    return Number(d.total) / (1 + rate / 100);
  }
  return 0;
}

function commRateForOrder(d, user) {
  // النسبة المخصّصة لهذا الطلب (يحددها المالك من نافذة الطلب) تغلب اللقطة — كما في الواجهة والتقارير
  if (d && d.mandoubRate !== undefined && d.mandoubRate !== null && d.mandoubRate !== '' && Number.isFinite(Number(d.mandoubRate))) return Number(d.mandoubRate);
  if (d && d.commRates && d.commRates.ownerRate !== undefined) return Number(d.commRates.ownerRate);
  if (user && user.rate !== undefined) return Number(user.rate);
  return 0;
}

function shareRateForOrder(d) {
  if (d && d.shareRate !== undefined && d.shareRate !== null && d.shareRate !== '' && Number.isFinite(Number(d.shareRate))) return Number(d.shareRate);
  if (d && d.commRates && d.commRates.shareRate !== undefined) return Number(d.commRates.shareRate);
  return 0;
}

/* ------------------------------ تقرير المناديب ------------------------------ */

async function mandoubsReport(env, user, query) {
  const canViewAll = hasPerm(user, 'reports.view_all', user.permissions);
  if (!canViewAll) throw new HttpError(403, 'غير مصرح');

  const from = String(query.get('from') || '');
  const to = String(query.get('to') || '');

  // جميع المناديب (الدور mandoub)
  const users = await env.DB.prepare('SELECT id, name, username, parent_id FROM users WHERE role = ? AND active = 1').bind('mandoub').all();
  const mandoubs = (users.results || []).map((u) => ({
    id: u.id, name: u.name, username: u.username, parent_id: u.parent_id,
    count: 0, revenue: 0, cost: 0, profit: 0, commission: 0, share: 0,
    directCount: 0, directRevenue: 0, directCost: 0, directProfit: 0,
  }));

  // بناء خريطة الآباء والأبناء للتسلسل الهرمي
  const childrenMap = new Map(); // parent_id -> [childIds]
  const mandoubMap = new Map();  // id -> mandoub entry
  for (const m of mandoubs) {
    mandoubMap.set(m.id, m);
    if (!childrenMap.has(m.parent_id)) childrenMap.set(m.parent_id, []);
    if (m.parent_id) childrenMap.get(m.parent_id).push(m.id);
  }

  // جلب الطلبات المصدّقة في الفترة (تُحسب لكل مندوب مرة واحدة فقط לפי المالك المباشر)
  let sql = 'SELECT id, created_by, data FROM orders WHERE status = ?';
  const binds = ['delivered'];
  if (from) { sql += ' AND date(created_at) >= ?'; binds.push(from); }
  if (to) { sql += ' AND date(created_at) <= ?'; binds.push(to); }
  const rows = await env.DB.prepare(sql).bind(...binds).all();
  // أساس العمولة من الإعدادات (كما في الواجهة): صافي الربح أو الإجمالي شامل الضريبة
  const srow = await env.DB.prepare('SELECT data FROM settings WHERE id = 1').first();
  const byTotal = (safeParse(srow && srow.data, {}) || {}).commBase === 'total';

  const ordersByOwner = new Map(); // ownerId -> orders[]
  for (const r of (rows.results || [])) {
    let d;
    try { d = JSON.parse(r.data); } catch { d = {}; }
    const createdBy = r.created_by;
    if (!ordersByOwner.has(createdBy)) ordersByOwner.set(createdBy, []);
    const revenue = orderRevenueFromData(d);
    const cost = computeOrderCost(d);
    const base = byTotal ? (Number.isFinite(Number(d.total)) ? Number(d.total) : 0) : (revenue > 0 ? revenue - cost : 0);
    ordersByOwner.get(createdBy).push({
      id: r.id, number: r.number, status: r.status,
      revenue, cost,
      profit: revenue - cost,
      commission: base * commRateForOrder(d, { rate: 0 }) / 100,
      share: base * shareRateForOrder(d) / 100,
    });
  }

  // دالة تجميعentzia من الأسفل إلى الأعلى (post-order traversal)
  function aggregateMandoub(mid) {
    const m = mandoubMap.get(mid);
    if (!m) return { count: 0, revenue: 0, cost: 0, profit: 0, commission: 0, share: 0 };
    let rev = 0, cost = 0, profit = 0, commission = 0, share = 0, count = 0;

    // طلبات هذا المندوب مباشرة
    const ownOrders = ordersByOwner.get(mid) || [];
    for (const o of ownOrders) {
      rev += o.revenue; cost += o.cost; profit += o.profit;
      commission += o.commission; share += o.share; count += 1;
    }

    // طلبات الأبناء (التسلسل الهرمي) - يُضاف للمندوب الحالي دون تكرار مع المندوب الابن نفسه
    const children = childrenMap.get(m.id) || [];
    for (const childId of children) {
      const childAgg = aggregateMandoub(childId);
      rev += childAgg.revenue; cost += childAgg.cost; profit += childAgg.profit;
      commission += childAgg.commission; share += childAgg.share; count += childAgg.count;
    }

    m.count = count; m.revenue = rev; m.cost = cost; m.profit = profit;
    m.commission = commission; m.share = share;
    m.directCount = ownOrders.length;
    m.directRevenue = ownOrders.reduce((s, o) => s + o.revenue, 0);
    m.directCost = ownOrders.reduce((s, o) => s + o.cost, 0);
    m.directProfit = ownOrders.reduce((s, o) => s + o.profit, 0);

    return { count, revenue: rev, cost, profit, commission, share };
  }

  // 시작 من الجذور (المندوبون الذين ليس لهم أب)
  const result = [];
  for (const m of mandoubs) {
    if (!m.parent_id || !mandoubMap.has(m.parent_id)) {
      aggregateMandoub(m.id);
      result.push({
        id: m.id, name: m.name, username: m.username, parent_id: m.parent_id,
        count: m.count, revenue: m.revenue, cost: m.cost, profit: m.profit,
        commission: m.commission, share: m.share,
        directCount: m.directCount, directRevenue: m.directRevenue,
        directCost: m.directCost, directProfit: m.directProfit,
      });
    }
  }

  // أيضًا أضف المناديب الذين لديهم أب (كEntries فرعية)، لكن بعرض مستوياتهم
  for (const m of mandoubs) {
    if (m.parent_id && mandoubMap.has(m.parent_id)) {
      //已 processed via aggregation above, but include in result for flat listing
      const existing = result.find(r => r.id === m.id);
      if (!existing) {
        result.push({
          id: m.id, name: m.name, username: m.username, parent_id: m.parent_id,
          count: m.count, revenue: m.revenue, cost: m.cost, profit: m.profit,
          commission: m.commission, share: m.share,
          directCount: m.directCount, directRevenue: m.directRevenue,
          directCost: m.directCost, directProfit: m.directProfit,
        });
      }
    }
  }

  // التقرير لكل المناديب: الأرقام الحساسة تتبع صلاحيات «الكل» لمن يطلبه
  return { ok: true, mandoubs: result.map((m) => redactMoney(user, m, false)) };
}

/** حجب التكلفة/الربح/العمولة عمّن لا يملك صلاحيتها — التقارير لا تتجاوز ما تحجبه المزامنة.
    own = السجل يخص المستخدم نفسه (فتكفي ‎_own)، وإلا تلزم ‎_all. null = محجوب (لا صفر مضلِّل). */
function redactMoney(user, rec, own) {
  const can = (p) => hasPerm(user, p + (own ? '_own' : '_all'), user.permissions) || (own && hasPerm(user, p + '_all', user.permissions));
  const out = { ...rec };
  if (!can('costs.view')) for (const k of ['cost', 'directCost', 'totalCost']) if (k in out) out[k] = null;
  if (!can('costs.view') || !can('profit.view')) for (const k of ['profit', 'directProfit', 'totalProfit']) if (k in out) out[k] = null;
  if (!can('commission.view')) for (const k of ['commission', 'share']) if (k in out) out[k] = null;
  return out;
}

/* ------------------------------ تقرير الطلبات والمدفوعات ------------------------------ */

async function ordersSummary(env, user, query) {
  const canViewAll = hasPerm(user, 'reports.view_all', user.permissions);
  const canViewOwn = hasPerm(user, 'reports.view_own', user.permissions);
  if (!canViewAll && !canViewOwn) throw new HttpError(403, 'غير مصرح');

  const from = String(query.get('from') || '');
  const to = String(query.get('to') || '');
  const statusFilter = String(query.get('status') || '');
  const userFilter = String(query.get('userId') || '');
  const dRe = /^\d{4}-\d{2}-\d{2}$/;
  if (from && !dRe.test(from)) throw new HttpError(400, 'صيغة التاريخ غير صحيحة (from)');
  if (to && !dRe.test(to)) throw new HttpError(400, 'صيغة التاريخ غير صحيحة (to)');

  let sql = 'SELECT id, number, status, customer_name, created_by, created_at, data, updated_at FROM orders';
  const binds = [];
  const wh = [];
  if (!canViewAll) {
    // مقيّد برؤية طلباته فقط
    wh.push('created_by = ?');
    binds.push(user.id);
  } else if (userFilter) {
    wh.push('created_by = ?');
    binds.push(userFilter);
  }
  if (from) { wh.push('date(created_at) >= ?'); binds.push(from); }
  if (to) { wh.push('date(created_at) <= ?'); binds.push(to); }
  if (statusFilter) { wh.push('status = ?'); binds.push(statusFilter); }
  if (wh.length) sql += ' WHERE ' + wh.join(' AND ');
  sql += ' ORDER BY created_at DESC';
  const rows = await env.DB.prepare(sql).bind(...binds).all();

  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const out = [];
  let totalRevenue = 0, totalPaid = 0, totalRemaining = 0, totalCost = 0;
  const byStatus = {};
  for (const r of (rows.results || [])) {
    let d;
    try { d = JSON.parse(r.data || '{}'); } catch { d = {}; }
    const st = String(d.status || r.status || 'new');
    const revenue = orderRevenueFromData(d);
    const cost = computeOrderCost(d);
    const paid = num(d.paid);
    const remaining = num(d.remaining);
    if (!byStatus[st]) byStatus[st] = { count: 0, revenue: 0, paid: 0, remaining: 0, cost: 0 };
    byStatus[st].count++;
    byStatus[st].revenue += revenue;
    byStatus[st].paid += paid;
    byStatus[st].remaining += remaining;
    byStatus[st].cost += cost;
    totalRevenue += revenue; totalPaid += paid; totalRemaining += remaining; totalCost += cost;
    out.push(redactMoney(user, {
      id: r.id, number: r.number, status: st, customer: d.customer || {},
      created_by: r.created_by, created_at: d.createdAt || r.created_at, updated_at: r.updated_at,
      subtotal: num(d.subtotal), total: num(d.total), paid, remaining,
      discount: num(d.discount), vatRate: num(d.vatRate), vatAmount: num(d.vatAmount),
      cost, profit: revenue - cost,
      payments: Array.isArray(d.payments) ? d.payments : [],
    }, r.created_by === user.id));
  }
  // أي طلب حُجبت تكلفته/ربحه يحجب الإجمالي أيضاً — وإلا يُستنتج المحجوب بالطرح
  const costHidden = out.some((o) => o.cost === null);
  const profitHidden = out.some((o) => o.profit === null);
  if (costHidden) for (const s of Object.values(byStatus)) s.cost = null;

  return {
    ok: true,
    from, to,
    count: out.length,
    totalRevenue, totalPaid, totalRemaining,
    totalCost: costHidden ? null : totalCost,
    netProfit: (costHidden || profitHidden) ? null : totalRevenue - totalCost,
    byStatus,
    orders: out,
  };
}

/* ------------------------------ المصادقة والصلاحيات ------------------------------ */
function tokenOf(request) {
  const h = request.headers.get('x-session-token');
  if (h) return h;
  const a = request.headers.get('authorization') || '';
  return a.startsWith('Bearer ') ? a.slice(7) : null;
}

async function currentUser(env, token) {
  if (!token) return null;
  const row = await env.DB.prepare(
    'SELECT u.id, u.username, u.name, u.role, u.active, u.must_change_password FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ? AND u.active = 1'
  ).bind(token, now()).first();
  if (!row) return null;
  const permissions = await loadUserPermissions(env, row.id);
  // هوية المالك من البيئة وحدها (لا من الطلب ولا من القاعدة)، وبدور مدير ونشِط
  const ownerId = ownerIdOf(env);
  const isOwner = !!ownerId && String(row.id) === ownerId && row.role === 'admin';
  return Object.assign({}, row, { permissions, ownerId, isOwner });
}

function requireAdmin(user) {
  if (!user || !hasPerm(user, 'admin.core', user.permissions)) throw new HttpError(403, 'هذه العملية لمالك النظام فقط');
}

function requireOwner(user) {
  if (!user || user.isOwner !== true) throw new HttpError(403, 'هذه العملية لمالك النظام فقط');
}

function requirePerm(user, perm) {
  if (!user || !hasPerm(user, perm, user.permissions)) throw new HttpError(403, 'غير مصرح');
}

function requireAnyPerm(user, perms) {
  if (!user || !perms.some((p) => hasPerm(user, p, user.permissions))) throw new HttpError(403, 'غير مصرح');
}

const publicUser = (u) => ({ id: u.id, name: u.name, username: u.username, role: u.role, active: !!u.active, isOwner: u.isOwner === true });

/* الحد من تخمين كلمات المرور: 5 محاولات فاشلة لاسم المستخدم أو 20 من نفس
   العنوان خلال 15 دقيقة تُقفل الدخول 15 دقيقة. */
const LOCK_MIN = 15;
const LOCK_LIMITS = { u: 5, ip: 20 };

async function loginLocked(env, keys) {
  const rows = await env.DB.prepare(`SELECT k, until FROM login_fail WHERE k IN (${keys.map(() => '?').join(',')})`).bind(...keys).all();
  const t = now();
  const lock = rows.results.filter((r) => r.until && r.until > t).sort((a, b) => (a.until < b.until ? 1 : -1))[0];
  return lock ? Math.max(1, Math.ceil((new Date(lock.until) - Date.now()) / 60000)) : 0;
}

async function loginFailed(env, keys) {
  const t = now();
  const windowStart = new Date(Date.now() - LOCK_MIN * 60000).toISOString();
  const until = new Date(Date.now() + LOCK_MIN * 60000).toISOString();
  for (const k of keys) {
    const row = await env.DB.prepare('SELECT n, first_at FROM login_fail WHERE k = ?').bind(k).first();
    // محاولة قديمة خارج النافذة لا تُحسب: يبدأ العدّ من جديد
    const n = row && row.first_at > windowStart ? Number(row.n) + 1 : 1;
    const first = row && row.first_at > windowStart ? row.first_at : t;
    const limit = LOCK_LIMITS[k.split(':')[0]] || 5;
    await env.DB.prepare('INSERT INTO login_fail (k, n, first_at, until) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n, first_at = excluded.first_at, until = excluded.until')
      .bind(k, n, first, n >= limit ? until : null).run();
  }
}

async function login(env, body, request) {
  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');
  const ip = (request && request.headers.get('CF-Connecting-IP')) || '';
  const keys = ['u:' + username].concat(ip ? ['ip:' + ip] : []);
  const mins = await loginLocked(env, keys);
  if (mins) return { ok: false, error: 'locked', minutes: mins };
  const u = await env.DB.prepare('SELECT * FROM users WHERE lower(username) = ?').bind(username).first();
  if (!u) { await loginFailed(env, keys); return { ok: false, error: 'bad_credentials' }; }
  const parts = String(u.password_hash || '').split('$');
  const storedIter = parts.length === 4 && parts[0] === 'pbkdf2' ? Number(parts[1]) || DEFAULT_ITER : DEFAULT_ITER;
  if (storedIter > 100000) { return { ok: false, error: 'password_needs_reset', minutes: 0 }; }
  if (!(await verifyPassword(password, u.password_hash))) { await loginFailed(env, keys); return { ok: false, error: 'bad_credentials' }; }
  if (!u.active) return { ok: false, error: 'inactive' };
  // نجاح الدخول يمسح عدّاد اسم المستخدم **و** عدّاد العنوان معاً: فبدون ذلك يبقى
  // فشل مستخدمين آخرين على نفس الشبكة (wifi المكتب/الجوال) متراكماً ويُقفل دخول
  // الجميع من العنوان نفسه رغم صحة كلمة مرورهم.
  await env.DB.batch(keys.map((k) => env.DB.prepare('DELETE FROM login_fail WHERE k = ?').bind(k)));
  const token = randomToken();
  const created = now();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(created),
    env.DB.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(token, u.id, created, expires),
  ]);
  // ترقية كلمة المرور تلقائياً عند الحاجة قبل إنشاء الجلسة
  await maybeUpgradePassword(env, u.id, password, u.password_hash);
  await pwvSave(env, u.id, password, true);   // كلمة المرور الحالية تُحفظ مشفّرة عند الدخول (للمالك وحده)
  // تُنهى الجلسات الأخرى عند تغيير كلمة المرور أو إيقاف الحساب
  const mustChangePassword = u.must_change_password === 1;
  return { ok: true, token, user: publicUser(u), mustChangePassword };
}

/* ------------------------------ البيانات ------------------------------ */
async function bootstrap(env, user) {
  const canViewAllOrders = hasPerm(user, "orders.view_all", user.permissions);
  const canViewOwnOrders = hasPerm(user, "orders.view_own", user.permissions);
  const canViewAllCosts = hasPerm(user, "costs.view_all", user.permissions);
  const canViewOwnCosts = hasPerm(user, "costs.view_own", user.permissions);
  const ordersQuery = (canViewAllOrders || canViewOwnOrders)
    ? (canViewAllOrders
        ? env.DB.prepare('SELECT data, created_by FROM orders ORDER BY created_at').all()
        : env.DB.prepare('SELECT data, created_by FROM orders WHERE created_by = ? ORDER BY created_at').bind(user.id).all())
    : Promise.resolve({ results: [] });
  const [settings, items, orders] = await Promise.all([
    env.DB.prepare('SELECT data FROM settings WHERE id = 1').first(),
    env.DB.prepare('SELECT data FROM items ORDER BY updated_at').all(),
    ordersQuery,
  ]);
  // الإدارة الكاملة (السجل ونسب العمولة) للمالك وحده — لا لدور «مدير»
  const admin = hasPerm(user, 'admin.core', user.permissions);
  const out = {
    // قدرات هذا الخادم: الواجهة الأحدث لا تعتمد على ميزة لم يُنشر خادمها بعد
    features: { serverNumbers: true, costsHidden: true },
    user: publicUser(user),
    // صلاحيات المستخدم الحالي الفعّالة: للواجهة لإخفاء ما لا يملكه فقط (الفرض في الخادم دائماً)
    permissions: [...effectivePermissions(user, user.permissions)],
    settings: (() => { const s = settings ? safeParse(settings.data, {}) : {}; if (s && !canViewAllCosts) delete s.estimate; return s; })(),
    items: items.results.map((r) => { const i = safeParse(r.data); return canViewAllCosts ? i : stripItemCost(i); }),
    // الملكية مصفّاة أعلاه من عمود قاعدة البيانات الموثوق، لا من بيانات الطلب.
    // لا نعيد صفوفاً جزئية للغير؛ ذلك يمنع التسريب عبر التفاصيل أو التصدير.
    // لا نعيد للغير إلا طلباته؛ والتكاليف لا تظهر إلا لمن يملك صلاحية رؤيتها.
    orders: orders.results.map((r) => {
      const o = safeParse(r.data, null);
      if (!o) return null;
      const owner = !!(r.created_by && r.created_by === user.id);
      const canViewCosts = canViewAllCosts || (canViewOwnCosts && owner);
      return canViewCosts ? o : stripCosts(o);
    }).filter(Boolean),
    users: [],
  };
  if (admin) {
    // آخر 3000 حدث فقط: السجل ينمو بلا حد، وتحميله كاملاً مع كل مزامنة يُبطئها
    const act = await env.DB.prepare('SELECT data FROM (SELECT data, at FROM activity ORDER BY at DESC LIMIT 3000) ORDER BY at').all();
    out.activity = act.results.map((r) => safeParse(r.data));
  }
  // قائمة المستخدمين لمن يملك users.view (لا الدور). نسب العمولة للمدير وحده.
  if (hasPerm(user, 'users.view', user.permissions)) {
    const users = await listUsers(env, user);
    out.users = admin ? users : users.map((u) => ({ ...u, rate: null, parentRate: null }));
  }
  // للمديرين: هل حُدِّد مالك النظام؟ (الواجهة تنبّه إن لم يُضبط OWNER_USER_ID أو كان غير صالح)
  if (user.role === 'admin') {
    const ownerId = ownerIdOf(env);
    const ownerRow = ownerId ? await env.DB.prepare("SELECT id FROM users WHERE id = ? AND role = 'admin' AND active = 1").bind(ownerId).first() : null;
    out.owner = { configured: !!ownerRow };
  }
  return out;
}

/* ------------------------------ التحقق المالي ------------------------------
   فحص الشكل قبل أي كتابة: أرقام حقيقية محدودة فقط — يُرفض NaN وInfinity
   والنصوص الجزئية مثل "10abc" (JSON يحوّل NaN إلى null فيُرفض حيث يلزم رقم).
   السياسات المعتمدة هنا: لا سالب في الأسعار/الكميات/التكاليف/الخصم/النسب،
   والخصم بين صفر والمجموع. إشارة مبلغ الدفعة وحدها مسموحة (الاسترداد سالب). */
const isFinNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isOptNum = (v) => v === undefined || v === null || v === '' || isFinNum(v);
const isOptNonNeg = (v) => v === undefined || v === null || v === '' || (isFinNum(v) && v >= 0);
const finErr = (f) => { throw new HttpError(400, 'قيمة مالية غير صالحة: ' + f); };

function checkOrderFin(o) {
  if (!o || typeof o !== 'object' || typeof o.id !== 'string' || !o.id) finErr('order.id');
  if (!(o.number === null || o.number === undefined || o.number === '' ||
        (isFinNum(o.number) && Number.isInteger(o.number) && o.number >= 0))) finErr('order.number');
  for (const f of ['subtotal', 'vatAmount', 'total', 'paid', 'remaining', 'costTotal', 'vatRate']) {
    if (!isOptNum(o[f])) finErr('order.' + f);
  }
  // القيم غير السالبة في الطلبات (الخصم والنسب وغيرها لا تقبل أقل من صفر)
  for (const f of ['subtotal', 'total', 'remaining', 'vatRate', 'vatAmount']) {
    if (o[f] !== undefined && o[f] !== null && o[f] !== '' && !(isFinNum(o[f]) && o[f] >= 0)) finErr('order.' + f);
  }
  // صرف العمولة: { owner|parent: { at: 'YYYY-MM-DD', amount ≥ 0, … } } فقط
  if (o.commPaid !== undefined && o.commPaid !== null) {
    if (typeof o.commPaid !== 'object' || Array.isArray(o.commPaid)) finErr('order.commPaid');
    for (const [k, v] of Object.entries(o.commPaid)) {
      if (k !== 'owner' && k !== 'parent' && k !== 'partner') finErr('order.commPaid');
      if (!v || typeof v !== 'object' || typeof v.at !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v.at) || !(isFinNum(v.amount) && v.amount >= 0)) finErr('order.commPaid.' + k);
    }
  }
  // الخصم والنسب: أرقام غير سالبة، والخصم لا يتجاوز المجموع عند توفره
  for (const f of ['sellerRate', 'shareRate', 'othersRate']) {
    if (!isOptNonNeg(o[f])) finErr('order.' + f);
  }
  if (o.discount !== undefined && o.discount !== null && o.discount !== '') {
    if (!isFinNum(o.discount) || o.discount < 0) finErr('order.discount');
    if (isFinNum(o.subtotal) && o.discount > o.subtotal) finErr('order.discount');
  }
  if (o.vat !== undefined && o.vat !== null) {
    if (typeof o.vat !== 'object' || !isOptNum(o.vat.rate)) finErr('order.vat');
  }
  if (o.customer !== undefined && o.customer !== null) {
    if (typeof o.customer !== 'object') finErr('order.customer');
    else for (const f of ['name', 'phone', 'address', 'mapsUrl']) {
      const v = o.customer[f];
      if (v !== undefined && v !== null && typeof v !== 'string') finErr('order.customer.' + f);
    }
  }
  if (o.payments !== undefined && o.payments !== null) {
    if (!Array.isArray(o.payments)) finErr('order.payments');
    else for (const p of o.payments) {
      if (!p || typeof p !== 'object' || typeof p.id !== 'string') finErr('order.payments[]');
      if (!isFinNum(p.amount)) finErr('order.payments.amount');
    }
  }
  if (o.manualRows !== undefined && o.manualRows !== null) {
    if (!Array.isArray(o.manualRows)) finErr('order.manualRows');
    else for (const r of o.manualRows) {
      if (!r || typeof r !== 'object' || !isOptNonNeg(r.qty) || !isOptNonNeg(r.price) || !isOptNonNeg(r.cost)) finErr('order.manualRows');
    }
  }
  if (o.costs !== undefined && o.costs !== null) {
    if (typeof o.costs !== 'object') finErr('order.costs');
    else for (const k of Object.keys(o.costs)) { if (!isOptNonNeg(o.costs[k])) finErr('order.costs'); }
  }
  if (o.extraCosts !== undefined && o.extraCosts !== null) {
    if (!Array.isArray(o.extraCosts)) finErr('order.extraCosts');
    else for (const e of o.extraCosts) {
      if (!e || typeof e !== 'object' || !isOptNonNeg(e.amount)) finErr('order.extraCosts');
    }
  }
  // أعمال الموردين والمصانع: مبالغ غير سالبة، ونصوص محدودة، ودفعات بأنواع معروفة
  if (o.vendorJobs !== undefined && o.vendorJobs !== null) {
    const okStr = (v, n) => v === undefined || v === null || (typeof v === 'string' && v.length <= n);
    if (!Array.isArray(o.vendorJobs) || o.vendorJobs.length > 50) finErr('order.vendorJobs');
    else for (const j of o.vendorJobs) {
      if (!j || typeof j !== 'object' || !isOptNonNeg(j.amount) || !okStr(j.supplier, 120) || !okStr(j.desc, 200) || !okStr(j.id, 64)) finErr('order.vendorJobs');
      if (j.payments !== undefined && j.payments !== null) {
        if (!Array.isArray(j.payments) || j.payments.length > 50) finErr('order.vendorJobs.payments');
        else for (const p of j.payments) {
          if (!p || typeof p !== 'object' || !isOptNonNeg(p.amount) || !okStr(p.at, 30) || !okStr(p.note, 200) || !okStr(p.id, 64)
            || (p.kind !== undefined && !['advance', 'part', 'final'].includes(p.kind))) finErr('order.vendorJobs.payments');
        }
      }
    }
  }
  if (o.commRates !== undefined && o.commRates !== null) {
    if (typeof o.commRates !== 'object') finErr('order.commRates');
    else {
      for (const f of ['ownerRate', 'parentRate', 'shareRate']) if (!isOptNonNeg(o.commRates[f])) finErr('order.commRates.' + f);
      const pid = o.commRates.parentId;
      if (pid !== undefined && pid !== null && typeof pid !== 'string') finErr('order.commRates.parentId');
    }
  }
  for (const f of ['updatedAt', 'createdAt']) {
    if (o[f] !== undefined && o[f] !== null && typeof o[f] !== 'string') finErr('order.' + f);
  }
}

function checkItemFin(i) {
  if (!i || typeof i !== 'object' || typeof i.id !== 'string' || !i.id) finErr('item.id');
  if (i.price !== undefined && !(isFinNum(i.price) && i.price >= 0)) finErr('item.price');
  for (const f of ['w', 'h', 'depth']) {
    if (i[f] !== undefined && i[f] !== null && !(isFinNum(i[f]) && i[f] >= 0)) finErr('item.' + f);
  }
}

/* ذرية التدقيق (Phase 3.1): الطفرة الخاضعة للتدقيق وسجلها في نفس دفعة D1.
   استدعاء batch() واحد ذري (الكل أو لا شيء): فشل إدراج السجل يُسقط العملية
   نفس المصير لأي فشل لاحق — التغيير كله أو لا شيء. عند تجاوز الحد (50 عملية)
   لا ضمان عابر — حفظ الطلب الواحد (~3-10 بيانات) دائماً داخل مقطع واحد. */
async function sync(env, user, body) {
  let commDefaultsChanged = false;   // تغيّرت النسب الافتراضية في الإعدادات؟ (تُحدَّث الطلبات غير المصروفة بعد الحفظ)
  const ts = now();
  const stmts = [];
  const q = (sql, ...args) => stmts.push(env.DB.prepare(sql).bind(...args));

  // تحقق شكلي أولاً: أي حمولة مالية فاسدة تُرفض قبل منح الأرقام وقبل أي كتابة
  const it0 = body.items || {}, od0 = body.orders || {}, ac0 = body.activity || {};
  (it0.upsert || []).forEach(checkItemFin);
  (od0.upsert || []).forEach(checkOrderFin);
  for (const id of [...(it0.delete || []), ...(od0.delete || []), ...(ac0.delete || [])]) {
    if (typeof id !== 'string') finErr('delete id');
  }
  for (const a of (ac0.upsert || [])) {
    if (!a || typeof a.id !== 'string' || typeof a.at !== 'string') finErr('activity');
  }
  if (body.settings) {
    for (const f of ['vatRate', 'depositPct', 'quoteDays', 'sellerRate', 'shareRate', 'mandoubRate', 'mandoubParentRate']) {
      const v = body.settings[f];
      if (v !== undefined && v !== null && !(isFinNum(v) && v >= 0)) finErr('settings.' + f);
    }
    // شراكات العمولة: [{ a, b, rate, since }] — حتى 20 شراكة، موظفان مختلفان، ونسبة 0–100
    if (body.settings.partners !== undefined && body.settings.partners !== null) {
      const P = body.settings.partners;
      if (!Array.isArray(P) || P.length > 20) finErr('settings.partners');
      for (const p of P) {
        if (!p || typeof p !== 'object' || typeof p.a !== 'string' || typeof p.b !== 'string' || !p.a || !p.b || p.a === p.b
          || !(isFinNum(p.rate) && p.rate >= 0 && p.rate <= 100) || (p.since !== undefined && p.since !== '' && !(typeof p.since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.since)))) finErr('settings.partners');
      }
    }
    // أساس احتساب النسب: قيمتان فقط
    if (body.settings.commBase !== undefined && body.settings.commBase !== null && body.settings.commBase !== 'profit' && body.settings.commBase !== 'total') finErr('settings.commBase');
    // روابط التسويق لبوابة العميل: HTTPS فقط بلا مسافات ولا أقواس، والوصف نص قصير
    for (const f of ['mapsUrl', 'whatsapp', 'tiktok', 'instagram', 'snapchat', 'logoUrl']) {
      const v = body.settings[f];
      if (v !== undefined && v !== null && v !== '') {
        if (typeof v !== 'string' || !/^https:\/\//i.test(v.trim()) || /[\s<>"]/.test(v) || v.length > 500) finErr('settings.' + f);
      }
    }
    if (body.settings.tagline !== undefined && body.settings.tagline !== null && (typeof body.settings.tagline !== 'string' || body.settings.tagline.length > 140)) {
      finErr('settings.tagline');
    }
  }

  const it = body.items || {};
  if ((it.upsert && it.upsert.length) || (it.delete && it.delete.length)) {
    // الأصناف والأسعار صلاحية مستقلة عن إعدادات المحل
    requirePerm(user, 'items.manage');
    for (const i of (it.upsert || [])) {
      for (const k of ['cost', 'fabricPerM', 'foamPerM', 'laborPerM', 'sheetLen']) {
        const v = i && i[k];
        if (v !== undefined && v !== null && !(typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10000000)) finErr('item.' + k);
      }
    }
    for (const i of (it.upsert || [])) {
      if (i && i.purchaseCodes !== undefined && i.purchaseCodes !== null && (!Array.isArray(i.purchaseCodes) || i.purchaseCodes.length > 50 || i.purchaseCodes.some((c) => typeof c !== 'string' || c.length > 200))) finErr('item.purchaseCodes');
    }
    // من لا يرى التكاليف لا تصله أسعار الجملة: يُحفظ ما في القاعدة بدل أن يمحوه حفظه للصنف
    if (!canSeeAnyCost(user) && (it.upsert || []).length) {
      const ids = it.upsert.map((i) => i && i.id).filter(Boolean);
      for (let n = 0; n < ids.length; n += 50) {
        const chunk = ids.slice(n, n + 50);
        const rows = await env.DB.prepare(`SELECT id, data FROM items WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
        for (const r of rows.results || []) {
          const old = safeParse(r.data, {}) || {};
          const inc = it.upsert.find((i) => i && i.id === r.id);
          if (inc) ITEM_COST_FIELDS.forEach((k) => { if (old[k] !== undefined) inc[k] = old[k]; else delete inc[k]; });
        }
      }
    }
    (it.upsert || []).forEach((i) => q('INSERT INTO items (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at', i.id, JSON.stringify(i), ts));
    (it.delete || []).forEach((id) => q('DELETE FROM items WHERE id = ?', id));
  }

  const od = body.orders || {};
  // قراءة واحدة تخدم فحصين: الملكية، وحماية التعارض
  const existing = new Map();
  if ((od.upsert || []).length) {
    const ids = od.upsert.map((o) => o.id);
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const rows = await env.DB.prepare(`SELECT id, created_by, data FROM orders WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
      rows.results.forEach((r) => {
        const data = safeParse(r.data, {}) || {};
        existing.set(r.id, { owner: r.created_by, updatedAt: data.updatedAt || null, data });
      });
    }
  }
  // الإدارة الكاملة (نسب العمولة، ونسب الطلب لغيرك عند الإنشاء) للمالك وحده — لا لدور «مدير»
  const admin = hasPerm(user, 'admin.core', user.permissions);
  // نسب العمولة لغير المالك يحسبها الخادم من القاعدة (لا ما يرسله العميل): الإعدادات + صاحب الطلب
  let commCtx = null;
  if (!admin && (od.upsert || []).length) {
    const srow = await env.DB.prepare('SELECT data FROM settings WHERE id = 1').first();
    const ownerIds = [...new Set(od.upsert.map((o) => (existing.get(o.id) || {}).owner || user.id).filter(Boolean))];
    const owners = new Map();
    for (let i = 0; i < ownerIds.length; i += 50) {
      const chunk = ownerIds.slice(i, i + 50);
      const rows = await env.DB.prepare(`SELECT id, role, rate, parent_id, parent_rate FROM users WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
      for (const r of rows.results || []) owners.set(r.id, r);
    }
    commCtx = { settings: (srow && safeParse(srow.data, {})) || {}, owners };
  }

  /* ملكية الطلبات: تعديل طلب غيرك (أو طلب قديم بلا مالك) يتطلب orders.edit_all — يفرضه فحص
     الصلاحيات أدناه، لا الدور. نقل الملكية (تغيير createdBy) للمدير وحده. */
  if (!hasPerm(user, 'admin.core', user.permissions) && (od.upsert || []).length) {
    for (const o of od.upsert) {
      const row = existing.get(o.id);
      const expected = row ? row.owner : user.id;
      if (o.createdBy && o.createdBy !== expected) throw new HttpError(403, 'لا يمكن نسب الطلب إلى موظف آخر');
    }
  }

  // فحص الصلاحيات أولاً: قبل أي تحقق يكشف معلومة (أرقام، تعارض) عن طلب لا يحق للمستخدم تعديله
  // D3 permission checks for order upserts.
  const hasCostData = (x) => {
    if (!x || typeof x !== "object") return false;
    if (x.costs && Object.keys(x.costs).length) return true;
    if (Array.isArray(x.extraCosts) && x.extraCosts.length) return true;
    if (Array.isArray(x.vendorJobs) && x.vendorJobs.length) return true;
    if (x.costTotal !== undefined && x.costTotal !== null && x.costTotal !== "") return true;
    if (Array.isArray(x.manualRows) && x.manualRows.some((m) => m && m.cost !== undefined && m.cost !== null && m.cost !== "")) return true;
    return false;
  };
  for (const o of (od.upsert || [])) {
    const row = existing.get(o.id);
    const owner = !row || row.owner === user.id;
    if (!row) {
      if (!hasPerm(user, "orders.create", user.permissions)) throw new HttpError(403, "غير مصرح");
    } else if (owner) {
      if (!hasPerm(user, "orders.edit_own", user.permissions)) throw new HttpError(403, "غير مصرح");
    } else {
      if (!hasPerm(user, "orders.edit_all", user.permissions)) throw new HttpError(403, "غير مصرح");
    }
    if (hasCostIntent(o)) {
      const existingHadCosts = !!(row && hasCostData(row.data));
      const newHasCosts = hasCostData(o);
      const clearing = !newHasCosts;
      const perm = clearing
        ? (owner ? "costs.delete_own" : "costs.delete_all")
        : (existingHadCosts ? (owner ? "costs.edit_own" : "costs.edit_all") : (owner ? "costs.add_own" : "costs.add_all"));
      if (!hasPerm(user, perm, user.permissions)) throw new HttpError(403, "غير مصرح");
    }
    // الدفعات مال مستلَم: الإضافة والتعديل والحذف صلاحيات مستقلة (داخل حدود ملكية الطلب أعلاه)
    const pc = paymentChanges(row ? row.data : null, o);
    if (pc.added && !hasPerm(user, 'payments.add', user.permissions)) throw new HttpError(403, 'لا تملك صلاحية إضافة دفعة');
    if (pc.edited && !hasPerm(user, 'payments.edit', user.permissions)) throw new HttpError(403, 'لا تملك صلاحية تعديل الدفعات');
    if (pc.removed && !hasPerm(user, 'payments.delete', user.permissions)) throw new HttpError(403, 'لا تملك صلاحية حذف الدفعات');
  }

  // أرقام صريحة (طلبات قائمة): لا رقمين متماثلين لطلبين مختلفين — لا في الدفعة ولا في المخزّن
  const explicit = (od.upsert || []).filter((o) => o.number !== null && o.number !== undefined && o.number !== '');
  if (explicit.length) {
    const seenNums = new Map();
    for (const o of explicit) {
      if (seenNums.has(o.number) && seenNums.get(o.number) !== o.id) throw new HttpError(400, 'رقم طلب مكرر في الدفعة');
      seenNums.set(o.number, o.id);
    }
    const nums = [...new Set(explicit.map((o) => o.number))];
    for (let i = 0; i < nums.length; i += 50) {
      const chunk = nums.slice(i, i + 50);
      const rows = await env.DB.prepare(`SELECT id, number FROM orders WHERE number IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
      for (const r of rows.results) {
        if (!explicit.some((o) => o.id === r.id)) throw new HttpError(400, `رقم الطلب ${r.number} مستخدم في طلب آخر`);
      }
    }
  }

  // حماية التعارض: يرسل العميل النسخة التي انطلق منها (_base). إن كان على الخادم
  // نسخة أحدث فقد عدّله جهاز آخر بعد آخر مزامنة — نرفض بدل الكتابة فوقه صامتين.
  for (const o of od.upsert || []) {
    const row = existing.get(o.id);
    if (!row || !row.updatedAt) continue;          // طلب جديد أو بلا نسخة سابقة
    if (o._base === undefined) continue;           // عميل قديم: لا نكسره
    if (row.updatedAt !== o._base) {
      throw new HttpError(409, `الطلب ${o.number ? '#' + o.number : ''} عُدِّل من جهاز آخر بعد فتحك له`);
    }
  }

  // رقم الطلب يُمنح هنا عند أول حفظ ناجح لا قبله: كان يُحجز بطلب مستقل، فكل حفظ
  // يفشل بعده (انقطاع، خطأ) يترك فجوة في تسلسل أرقام الفواتير.
  const numbers = {};
  for (const o of od.upsert || []) {
    if (existing.has(o.id) || (o.number !== null && o.number !== undefined && o.number !== '')) continue;
    const r = await env.DB.prepare("UPDATE counters SET value = value + 1 WHERE key = 'order_no' RETURNING value").first();
    if (!r) throw new HttpError(500, 'عدّاد أرقام الطلبات غير موجود — شغّل schema.sql');
    numbers[o.id] = Number(r.value);
  }

  const waCands = [];
  const waOrderAt = new Map();
  let waCur = null;
  if ((od.upsert || []).length) {
    const srow = commCtx ? null : await env.DB.prepare('SELECT data FROM settings WHERE id = 1').first();
    waCur = ((commCtx ? commCtx.settings : (srow && safeParse(srow.data, {}))) || {}).currency || 'ر.س';
  }
  (od.upsert || []).forEach((o) => {
    const rec = { ...o };
    delete rec._base;                              // حقل نقل لا يُخزَّن
    if (numbers[rec.id] !== undefined) rec.number = numbers[rec.id];
    // طلب جديد من موظف: مالكه هو مرسله دائماً، لا ما يدّعيه الطلب
    if (!admin && !existing.has(rec.id)) { rec.createdBy = user.id; rec.createdByName = user.name; }
    // التكاليف والأرباح: فحص الملكية أعلاه يرفض طلبات الغير (403) قبل هنا،
    // فما يصل من موظف أو مندوب هو طلباته الخاصة — حفظ التكاليف فيها مسموح.
    // ما يرسله بلا أي أثر تكلفة ليس حذفاً: نسخه المحلية قد لم ترَ التكاليف
    // أصلاً (كانت مخفية عن الموظفين قديماً)، فتُستعاد من المخزّن لا تُمحى.
    if (!admin && !hasCostIntent(rec)) restoreCosts(rec, existing.has(rec.id) ? existing.get(rec.id).data : {});
    // نسب العمولة: غير المالك لا يغيّرها — تُستعاد من المخزّن، أو يحسبها الخادم لطلب بلا لقطة
    if (!admin) lockCommission(rec, existing.has(rec.id) ? existing.get(rec.id).data : null,
      commCtx.owners.get((existing.get(rec.id) || {}).owner || user.id) || null, commCtx.settings);
    // أتعاب الموظفين في الطلب يكتبها الخادم وحده (من staff_dues): ما يرسله أي عميل يُستبدل بالمخزّن
    { const prevD = existing.has(rec.id) ? existing.get(rec.id).data : null;
      if (prevD && prevD.staffDues !== undefined) rec.staffDues = prevD.staffDues; else delete rec.staffDues; }
    // created_by يُحدَّث أيضاً: بدونه يبقى نقل الملكية في JSON فقط، ويرفض فحص الملكية
    // (المبني على العمود) تعديلات المالك الجديد. COALESCE تحمي الطلبات القديمة بلا مالك.
    q(
      'INSERT INTO orders (id, number, status, customer_name, created_by, created_at, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET number = excluded.number, status = excluded.status, customer_name = excluded.customer_name, created_by = COALESCE(excluded.created_by, orders.created_by), data = excluded.data, updated_at = excluded.updated_at',
      rec.id, rec.number ?? null, rec.status ?? null, (rec.customer && rec.customer.name) || '', rec.createdBy ?? null, rec.createdAt ?? ts, JSON.stringify(rec), ts
    );
    waOrderAt.set(rec.id, stmts.length - 1);      // موضع بيان الطلب: تنبيهاته تُلصق به في المقطع نفسه
    waCands.push(...waOrderEvents(existing.has(rec.id) ? existing.get(rec.id).data : null, rec, rec.number ?? null, waCur, user, ts));
  });
  if (od.delete && od.delete.length) {
    // حذف طلبك: orders.delete_own، وطلب غيرك (أو بلا مالك): orders.delete_all
    if (!hasPerm(user, 'orders.delete_all', user.permissions)) {
      if (!hasPerm(user, 'orders.delete_own', user.permissions)) throw new HttpError(403, 'غير مصرح');
      for (let i = 0; i < od.delete.length; i += 50) {
        const chunk = od.delete.slice(i, i + 50);
        const rows = await env.DB.prepare(`SELECT id, created_by FROM orders WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
        if (rows.results.some((r) => r.created_by !== user.id)) throw new HttpError(403, 'غير مصرح');
      }
    }
    od.delete.forEach((id) => q('DELETE FROM orders WHERE id = ?', id));
  }

  const ac = body.activity || {};
  // سجل التحديثات سجل تدقيق: الموظف يضيف أحداثاً باسمه فقط ولا يعدّل حدثاً موجوداً.
  // المدير وحده يكتب فوقها (الاستيراد يعيد أحداث الجميع بأسمائهم الأصلية).
  const staff = !admin;
  // D3 permission checks for activity upserts.
  for (const a of (ac.upsert || [])) {
    if (a && a.orderId) {
      const own = await verifyOrderOwnership(env, user, a.orderId);
      if (own.allowed) {
        if (!hasPerm(user, "orders.edit_own", user.permissions)) throw new HttpError(403, "غير مصرح");
      } else {
        if (!hasPerm(user, "orders.edit_all", user.permissions)) throw new HttpError(403, "غير مصرح");
      }
    } else if (user.role !== "admin") {
      if (!hasPerm(user, "orders.edit_own", user.permissions)) throw new HttpError(403, "غير مصرح");
    }
  }

  (ac.upsert || []).forEach((a) => {
    const rec = staff ? { ...a, userId: user.id, userName: user.name } : { ...a };
    // حدث إنشاء طلب جديد يُكتب قبل أن يُعرف رقمه
    if (rec.orderId && numbers[rec.orderId] !== undefined && !rec.orderNo) rec.orderNo = numbers[rec.orderId];
    q(`INSERT INTO activity (id, at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO ${staff ? 'NOTHING' : 'UPDATE SET data = excluded.data'}`, rec.id, rec.at || ts, JSON.stringify(rec));
  });
  if (ac.clear) { requirePerm(user, 'orders.delete_all'); q('DELETE FROM activity'); }
  else if (ac.delete && ac.delete.length) { requirePerm(user, 'orders.delete_all'); ac.delete.forEach((id) => q('DELETE FROM activity WHERE id = ?', id)); }

  if (body.settings) {
    requirePerm(user, 'settings.manage');
    // إعدادات التكلفة التقديرية: شكل صالح فقط، ومن لا يرى التكاليف لا يمحوها
    { const E = body.settings.estimate;
      if (E !== undefined && E !== null) {
        if (typeof E !== 'object' || Array.isArray(E) || JSON.stringify(E).length > 8000) finErr('settings.estimate');
        if (E.workshops !== undefined && (!Array.isArray(E.workshops) || E.workshops.length > 10)) finErr('settings.estimate');
      }
      if (!canSeeAnyCost(user)) {
        const srow = await env.DB.prepare('SELECT data FROM settings WHERE id = 1').first();
        const old = (srow && safeParse(srow.data, {})) || {};
        if (old.estimate !== undefined) body.settings.estimate = old.estimate; else delete body.settings.estimate;
      }
    }
    {
      const prevRow = await env.DB.prepare('SELECT data FROM settings WHERE id = 1').first();
      const prevS = (prevRow && safeParse(prevRow.data, {})) || {};
      commDefaultsChanged = ['sellerRate', 'mandoubRate', 'mandoubParentRate'].some((k) => rateOrNull(prevS[k]) !== rateOrNull(body.settings[k]));
    }
    q('INSERT INTO settings (id, data, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at', JSON.stringify(body.settings), ts);
  }

  // تنبيهات واتساب: تُلصق بيانات كل تنبيه بعد بيان طلبه مباشرة، ولا يفصل التقسيم (50 بياناً للمقطع) بينهما:
  // الطلب وتنبيهاته يُحفظان معاً أو يسقطان معاً حتى لو تجاوزت المزامنة 50 عملية. إعادة المحاولة لا تكرّرها.
  const waStmts = [];
  const waNew = await waQueueEvents(env, (sql, ...a) => waStmts.push(env.DB.prepare(sql).bind(...a)), waCands, user);
  const waAfter = new Map();
  waNew.forEach((e, k) => {
    const at = waOrderAt.has(e.order_id) ? waOrderAt.get(e.order_id) : stmts.length - 1;
    if (!waAfter.has(at)) waAfter.set(at, []);
    waAfter.get(at).push(waStmts[k]);
  });
  const groups = stmts.map((st, i) => [st, ...(waAfter.get(i) || [])]);

  // الدفعة الواحدة ذرية: أي فشل (بما فيه سجل التدقيق) يُسقط العملية كلها قبل أي كتابة
  let chunk = [];
  for (const g of groups) {
    if (chunk.length && chunk.length + g.length > 50) { await env.DB.batch(chunk); chunk = []; }
    chunk.push(...g);
  }
  if (chunk.length) await env.DB.batch(chunk);
  const out = { ok: true, applied: stmts.length, numbers };
  // النسب الافتراضية تغيّرت: كل طلب لم تُصرف عمولته يتبعها (ومن له نسبة خاصة يبقى على نسبته)
  if (commDefaultsChanged) out.commUpdated = await refreshUnpaidCommRates(env, null, body.settings);
  // الواجهة تعرض «إرسال تنبيه» لمن يملك صلاحية الإرسال فقط
  const waShow = await waVisibleNew(env, user, waNew);
  if (waShow.length) out.wa = waShow;
  return out;
}

/* --------------------- التكاليف: رؤية مملوكة وحفظ مقصود ---------------------
   المدير يرى التكاليف ويدخلها في كل الطلبات. والموظف والمندوب يُضافون
   التكاليف ويعدّلونها في طلباتهم الخاصة فقط: الملكية تُقرأ من العمود
   created_by في جدول orders (وهو نفسه أساس فحص الملكية في sync)، وطلب
   الغير يصل مكسوفاً stripCosts في bootstrap، وأي محاولة تعديله عبر /api/sync
   تُرفض 403 قبل الكتابة. الهوية والدور يأتان من جلسة الخادم لا من الحمولة. */
const COST_FIELDS = ['costs', 'costTotal', 'extraCosts', 'vendorJobs', 'staffDues', 'costUpdatedAt', 'costUpdatedByName'];

/** نسخة الطلب كما تصل الموظف: بلا تكلفة ولا ربح */
/* أسعار الجملة ومعدّلات الاستهلاك على الأصناف (والتقدير في الإعدادات): لمن يرى التكاليف فقط */
const ITEM_COST_FIELDS = ['cost', 'fabricPerM', 'foamPerM', 'laborPerM', 'sheetLen', 'costDate', 'purchaseCodes', 'supplier'];
function stripItemCost(i) {
  if (!i || typeof i !== 'object') return i;
  const r = { ...i };
  ITEM_COST_FIELDS.forEach((k) => delete r[k]);
  return r;
}
// أسعار الجملة أسرار الإدارة: لمن يرى تكاليف الجميع (costs.view_all) — لا لمن يرى تكاليف طلباته فقط
const canSeeAnyCost = (user) => hasPerm(user, 'costs.view_all', user.permissions);

function stripCosts(o) {
  if (!o || typeof o !== 'object') return o;
  const r = { ...o };
  COST_FIELDS.forEach((k) => delete r[k]);
  if (Array.isArray(r.manualRows)) {
    r.manualRows = r.manualRows.map((m) => {
      if (!m || m.cost === undefined) return m;
      const c = { ...m }; delete c.cost; return c;
    });
  }
  return r;
}

/* هل ما أرسله الموظف يحمل نيةً واضحة لتعديل التكاليف؟
   - ختم التكاليف (costUpdatedAt / costUpdatedByName) لا يكتبه في الواجهة
      لا تكتبها الواجهة إطلاقاً — لا يمكن تزويرها من جانب الموظف.
   - أمّا محتوى غير فارغ (تكاليف أصناف، بنود إضافية، تكلفة صنف يدوي،
     إجمالي) فلا يأتِ إلا من نسخة رأت التكاليف — أي تعديل مقصود أيضاً.
   - وانعدام الأثر كله يعني نسخة لم ترَ التكاليف (كانت مخفية عن الموظف
     قديماً، أو طلب جديد): لا تُعتبر حذفاً، وتُستعاد من المخزّن. */
function hasCostIntent(o) {
  if (!o || typeof o !== 'object') return false;
  if (o.costUpdatedAt !== undefined || o.costUpdatedByName !== undefined) return true;
  if (o.costs && typeof o.costs === 'object' && Object.keys(o.costs).length > 0) return true;
  if (Array.isArray(o.extraCosts) && o.extraCosts.length > 0) return true;
  if (Array.isArray(o.vendorJobs) && o.vendorJobs.length > 0) return true;
  if (o.costTotal !== undefined && o.costTotal !== null && o.costTotal !== '') return true;
  if (Array.isArray(o.manualRows) && o.manualRows.some((m) => m && m.cost !== undefined && m.cost !== null && m.cost !== '')) return true;
  return false;
}

/* نسب العمولة في الطلب (لقطة commRates ونسب البائع/المندوب/المشاركة): يحددها المالك وحده.
   لغيره: تُستعاد القيم المخزّنة كما هي (ما يرسله العميل يُهمل)، وطلب بلا لقطة تُحسب لقطته هنا من
   القاعدة بنفس معادلات الواجهة (sellerRateOf/mandoubOwnerRateOf/mandoubParentRateOf/shareRateOf). */
// commPaid (صرف العمولة) مثلها: يسجّله المالك وحده، وما يرسله غيره يُستبدل بالمخزّن
const COMMISSION_FIELDS = ['commRates', 'sellerRate', 'mandoubRate', 'shareRate', 'othersRate', 'commPaid'];
const rateOrNull = (v) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
function serverCommSnapshot(o, owner, s) {
  const isMan = !!(owner && owner.role === 'mandoub');
  const parentId = isMan && owner.parent_id ? String(owner.parent_id) : null;
  return {
    // البائع: نسبة الطلب ← نسبة الموظف الخاصة (صفحة المستخدمين) ← الافتراضي — نفس sellerRateOf في الواجهة
    ownerRate: isMan ? (rateOrNull(owner.rate) ?? rateOrNull(s.mandoubRate) ?? 0) : (rateOrNull(o.sellerRate) ?? rateOrNull(owner && owner.rate) ?? rateOrNull(s.sellerRate) ?? 0),
    parentId,
    parentRate: parentId ? (rateOrNull(owner.parent_rate) ?? rateOrNull(s.mandoubParentRate) ?? 0) : null,
    shareRate: rateOrNull(o.shareRate !== undefined ? o.shareRate : o.othersRate) ?? rateOrNull(s.shareRate) ?? 0,
  };
}
/** بعد تغيير نسبة موظف/مندوب (صفحة المستخدمين) أو النسب الافتراضية (الإعدادات): تحديث لقطة نسب العمولة
    في كل طلب لم تُصرف عمولته — المصروفة تبقى بنسبتها. لا يمس: النسبة المخصّصة لطلب بعينه (sellerRate/mandoubRate)،
    ولا حصة المشاركة، ولا الطلبات الملغاة. userIds = null ⇒ كل الطلبات (تغيير الإعدادات). يعيد عدد الطلبات المحدّثة. */
async function refreshUnpaidCommRates(env, userIds, settingsNow, report) {
  if (Array.isArray(userIds) && !userIds.length) return 0;
  const srow = settingsNow ? null : await env.DB.prepare('SELECT data FROM settings WHERE id = 1').first();
  const s = settingsNow || (srow && safeParse(srow.data, {})) || {};
  const users = new Map(((await env.DB.prepare('SELECT id, role, rate, parent_id, parent_rate FROM users').all()).results || []).map((u) => [String(u.id), u]));
  const rows = userIds
    ? (await env.DB.prepare(`SELECT id, created_by, status, data FROM orders WHERE created_by IN (${userIds.map(() => '?').join(',')})`).bind(...userIds.map(String)).all()).results || []
    : (await env.DB.prepare('SELECT id, created_by, status, data FROM orders').all()).results || [];
  const ts = now();
  const st = [];
  for (const r of rows) {
    if (r.status === 'cancelled') continue;
    const d = safeParse(r.data, null);
    if (!d || !d.commRates || typeof d.commRates !== 'object') continue;
    const owner = users.get(String(r.created_by || d.createdBy || ''));
    if (!owner) continue;
    const cp = d.commPaid || {};
    const fresh = serverCommSnapshot(d, owner, s);
    const cr = { ...d.commRates };
    const isMan = owner.role === 'mandoub';
    const custom = rateOrNull(isMan ? d.mandoubRate : d.sellerRate) !== null;
    if (!(cp.owner && cp.owner.at) && !custom) cr.ownerRate = fresh.ownerRate;
    if (!(cp.parent && cp.parent.at)) { cr.parentId = fresh.parentId; cr.parentRate = fresh.parentRate; }
    if (report) {
      // النسبة الحالية لصاحب الطلب بلا تخصيص الطلب: لمعرفة ما بقي مختلفاً ولماذا
      const plain = serverCommSnapshot({ ...d, sellerRate: undefined, mandoubRate: undefined }, owner, s).ownerRate;
      if (plain !== d.commRates.ownerRate || custom) {
        if (cp.owner && cp.owner.at) report.push({ number: d.number, rate: d.commRates.ownerRate, live: plain, kept: 'مصروفة' });
        else if (custom && plain !== rateOrNull(isMan ? d.mandoubRate : d.sellerRate)) report.push({ number: d.number, rate: rateOrNull(isMan ? d.mandoubRate : d.sellerRate), live: plain, kept: 'نسبة مخصّصة لهذا الطلب' });
      }
    }
    if (cr.ownerRate === d.commRates.ownerRate && cr.parentId === (d.commRates.parentId ?? null) && cr.parentRate === (d.commRates.parentRate ?? null)) continue;
    if (report) report.push({ number: d.number, rate: d.commRates.ownerRate, live: cr.ownerRate, updated: true });
    d.commRates = cr;
    d.updatedAt = ts;
    st.push(env.DB.prepare('UPDATE orders SET data = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(d), ts, r.id));
  }
  for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  return st.length;
}
/** تصحيح لمرة واحدة: طلبات غير مصروفة بقيت على نسبة قديمة لأن النسبة غُيّرت قبل التحديث التلقائي */
const COMM_REFRESH_KEY = 'comm_refresh_once_v1';
const commRefreshDone = new WeakSet();
async function commRefreshOnce(env) {
  if (commRefreshDone.has(env.DB)) return;
  commRefreshDone.add(env.DB);
  try {
    const done = await env.DB.prepare('SELECT value FROM counters WHERE key = ?').bind(COMM_REFRESH_KEY).first();
    if (done) return;
    await env.DB.prepare('INSERT INTO counters (key, value) VALUES (?, 1)').bind(COMM_REFRESH_KEY).run();
    await refreshUnpaidCommRates(env, null);
  } catch (e) { console.error('commRefreshOnce', e); }
}
function lockCommission(rec, prev, owner, s) {
  for (const k of COMMISSION_FIELDS) { if (prev && prev[k] !== undefined) rec[k] = prev[k]; else delete rec[k]; }
  if (!rec.commRates) rec.commRates = serverCommSnapshot(rec, owner, s || {});
}

/** الفرق بين دفعات النسخة المخزّنة والمرسلة (بالمعرّف): ما أُضيف، وما عُدِّل، وما حُذف.
    الدفعة «legacy» يولّدها العميل من المبلغ المدفوع لطلب قديم بلا سجل دفعات — ليست إضافة. */
function paymentChanges(prev, next) {
  const oldList = (prev && Array.isArray(prev.payments)) ? prev.payments.filter((p) => p && p.id) : [];
  const newList = (next && Array.isArray(next.payments)) ? next.payments.filter((p) => p && p.id) : [];
  const oldById = new Map(oldList.map((p) => [String(p.id), p]));
  const newIds = new Set(newList.map((p) => String(p.id)));
  const same = (a, b) => Number(a.amount) === Number(b.amount) && String(a.method || '') === String(b.method || '')
    && String(a.at || '') === String(b.at || '') && String(a.note || '') === String(b.note || '');
  let added = false, edited = false;
  for (const p of newList) {
    const o = oldById.get(String(p.id));
    if (!o) { if (!(p.id === 'legacy' && !oldList.length)) added = true; }
    else if (!same(o, p)) edited = true;
  }
  const removed = oldList.some((p) => !newIds.has(String(p.id)));
  return { added, edited, removed };
}

/** إعادة تكاليف النسخة المخزّنة إلى ما أرسله الموظف (وإسقاط أي تكلفة ادّعاها) */
function restoreCosts(rec, prev) {
  COST_FIELDS.forEach((k) => { if (prev && prev[k] !== undefined) rec[k] = prev[k]; else delete rec[k]; });
  const old = (prev && Array.isArray(prev.manualRows)) ? prev.manualRows : [];
  if (Array.isArray(rec.manualRows)) {
    rec.manualRows = rec.manualRows.map((m, i) => {
      if (!m || typeof m !== 'object') return m;
      const c = { ...m }; delete c.cost;
      // الصنف الإضافي يُطابَق بمعرّفه، والقديم بلا معرّف بموضعه واسمه معاً
      const src = (m.id && old.find((x) => x && x.id === m.id))
        || (old[i] && old[i].name === m.name && (!old[i].id || old[i].id === m.id) ? old[i] : null);
      if (src && src.cost !== undefined) c.cost = src.cost;
      return c;
    });
  }
  return rec;
}

/* ------------------------------ المستخدمون ------------------------------ */
/* ---------------- زوار الروابط العامة ----------------
   تُسجَّل الزيارات على الخادم عند تقديم صفحة الزوار العامة (بوابة العميل).
   سجلات الرابط التجريبي الملغى «expanded» تبقى في الجدول لكنها لا تُقرأ (VISIT_LINK_SQL). تُستثنى واجهة الموظفين (تحتاج جلسة) والروبوتات.
   العدّ يومي مجمّع (day, link) — لا يُخزَّن أي IP ولا بيانات شخصية. */
const VISIT_LINKS = {
  customer: 'بوابة العميل',
};
/* شرط SQL: الروابط المعتمدة فقط — يستبعد أي سجل قديم لرابط ملغى من كل الأرقام والتقارير */
const VISIT_LINK_SQL = 'link IN (' + Object.keys(VISIT_LINKS).map((k) => "'" + k + "'").join(', ') + ')';
// روبوتات/مكشّفون شائعون لا تُعدّ زياراتهم (تفقد الدقة إن استُثنوا، فلا تبالَغ)
const BOT_RE = /bot|crawler|spider|crawling|slurp|bingpreview|facebookexternalhit|whatsapp|telegrambot|discordbot|curl\/|wget|python-requests|headlesschrome|lighthouse|uptime|monitor|preview|scrapy|semrush|ahrefs|petalbot|applebot|ia_archiver|semrushbot/i;

/* المنطقة الزمنية: يوم الرياض (UTC+3). كل حدود الفترات تُحسب بتوقيت المحل،
    لا UTC — أي يوم يبدأ من منتصف الليل بتوقيت المحل لا بتوقيت غرينتش. */
function visitTzOffset(env) { return Number(env && env.VISIT_TZ_OFFSET_MIN) || 180; }

function visitDayKey(env, ts) {
  return new Date((ts || Date.now()) + visitTzOffset(env) * 60000).toISOString().slice(0, 10);
}
/** تاريخ اليوم قبل N يوماً بتوقيت المحل — يُستخدم لحدود الفترات */
function visitDayOffset(env, daysAgo) {
  const t = Date.now() - (Number(daysAgo) || 0) * 86400000;
  return visitDayKey(env, t);
}
/* بصمة زائر مجزّأة: تُبنى من IP + User-Agent + اليوم ثم تُجزّأ بـ SHA-256.
   لا يُخزَّن أي عنوان IP ولا مُعرّف جهاز — بصمة يومية فقط، تنتهي صلاحيتها مع اليوم،
   فلا يمكن التعرّف على شخص من سجل سابق. */
async function visitorFingerprint(request, day) {
  const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '';
  const ua = request.headers.get('user-agent') || '';
  const salt = 'majlis-visit-v1|' + day + '|' + ip + '|' + ua;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt));
  return Array.from(new Uint8Array(buf)).slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** تسجيل زيارة رابط (تجاهل الروبوتات؛ الأخطاء لا تُفشل تقديم الصفحة) */
async function recordVisit(env, request, link) {
  try {
    if (!env.DB || !VISIT_LINKS[link]) return;
    // ضمان الجداول محلياً: لا نعتمد على ensureSeed لأنه قد يتوقف عند خطأ غير متعلق
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS link_visits (day TEXT NOT NULL, link TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, link))').run().catch(ignoreExistsObject);
  /* بصمة الزائر اليومية: مشتقة من اليوم (لا من الرابط) — تُخزَّن كبصمة مُبهمة.
     لا تُخزَّن عناوين IP ولا مُعرّفات الأجهزة؛ البصمة مشتقة من اليوم فينتهي أثرها مع اليوم.
     يُحذف ما قبل ٤٠ يوماً عند كل تسجيل فلا ينمو الجدول بلا سقف. */
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS link_visitors (day TEXT NOT NULL, link TEXT NOT NULL, fp TEXT NOT NULL, PRIMARY KEY (day, link, fp))').run().catch(ignoreExistsObject);
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS link_visitors (day TEXT NOT NULL, link TEXT NOT NULL, fp TEXT NOT NULL, PRIMARY KEY (day, link, fp))').run().catch(ignoreExistsObject);
    const ua = (request.headers.get('user-agent') || '');
    if (!ua || BOT_RE.test(ua)) return;
    const day = visitDayKey(env);
    // زائر فريد: بصمة اليوم — تحديث الصفحة لا يُنشئ زائراً جديداً لنفس الجهاز
    const fp = await visitorFingerprint(request, day);
    await env.DB.prepare('INSERT OR IGNORE INTO link_visitors (day, link, fp) VALUES (?, ?, ?)').bind(day, link, fp).run();
    // نمط upsert محمول: قراءة الزيادة ثم INSERT OR REPLACE (بدل ON CONFLICT المدعوم في D1 فقط)
    const cur = await env.DB.prepare('SELECT n FROM link_visits WHERE day = ? AND link = ?').bind(day, link).first();
    const next = (Number(cur && cur.n) || 0) + 1;
    await env.DB.prepare('INSERT OR REPLACE INTO link_visits (day, link, n) VALUES (?, ?, ?)').bind(day, link, next).run();
    // تنظيف دوري: بصمة اليوم تكفي للفترات المطلوبة فلا ينمو الجدول بلا سقف
    await env.DB.prepare('DELETE FROM link_visitors WHERE day < ?').bind(visitDayOffset(env, 40)).run();
  } catch (e) { console.warn('recordVisit failed:', e && e.message); /* إحصاء لا يعطّل الخدمة */ }
}

/* ---------------- فتح الموظفين للتطبيق ----------------
   يُسجَّل عند تحميل بيانات التطبيق (/api/bootstrap) لمستخدم مسجّل الدخول — بالاسم، لأن الموظف معروف.
   المزامنة الدورية (كل 30 ثانية) تستدعي المسار نفسه، فلا تُعدّ «فتحاً» جديداً إلا بعد غياب 30 دقيقة،
   ولا يُكتب في القاعدة أكثر من مرة كل 5 دقائق لكل موظف. الأخطاء لا تعطّل التطبيق. */
const STAFF_OPEN_GAP_MS = 30 * 60000;
const STAFF_TOUCH_MS = 5 * 60000;
async function recordStaffVisit(env, user) {
  try {
    if (!env.DB || !user || !user.id) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS staff_visits (day TEXT NOT NULL, user_id TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 1, first_at TEXT NOT NULL, last_at TEXT NOT NULL, PRIMARY KEY (day, user_id))').run().catch(ignoreExistsObject);
    const day = visitDayKey(env);
    const ts = Date.now(), iso = new Date(ts).toISOString();
    const cur = await env.DB.prepare('SELECT n, last_at FROM staff_visits WHERE day = ? AND user_id = ?').bind(day, user.id).first();
    if (!cur) {
      await env.DB.prepare('INSERT OR IGNORE INTO staff_visits (day, user_id, n, first_at, last_at) VALUES (?, ?, 1, ?, ?)').bind(day, user.id, iso, iso).run();
      return;
    }
    const gap = ts - (Date.parse(cur.last_at) || 0);
    if (gap < STAFF_TOUCH_MS) return;
    const n = (Number(cur.n) || 0) + (gap >= STAFF_OPEN_GAP_MS ? 1 : 0);
    await env.DB.prepare('UPDATE staff_visits SET n = ?, last_at = ? WHERE day = ? AND user_id = ?').bind(n, iso, day, user.id).run();
  } catch (e) { console.warn('recordStaffVisit failed:', e && e.message); }
}

/** فتح الموظفين للتطبيق في فترة: يومياً (عدد الموظفين ومرات الفتح) ولكل موظف (أيام الدخول، مرات الفتح، آخر نشاط). */
async function staffVisits(env, from, to) {
  const out = { daily: [], byUser: [] };
  try {
    out.daily = ((await env.DB.prepare('SELECT day, COUNT(*) AS users, COALESCE(SUM(n),0) AS opens FROM staff_visits WHERE day >= ? AND day <= ? GROUP BY day').bind(from, to).all()).results || [])
      .map((r) => ({ day: r.day, users: Number(r.users) || 0, opens: Number(r.opens) || 0 }));
    out.byUser = ((await env.DB.prepare(`SELECT s.user_id AS id, u.name AS name, u.username AS username, u.role AS role, COUNT(*) AS days, COALESCE(SUM(s.n),0) AS opens, MAX(s.last_at) AS last_at
        FROM staff_visits s LEFT JOIN users u ON u.id = s.user_id WHERE s.day >= ? AND s.day <= ? GROUP BY s.user_id ORDER BY last_at DESC`).bind(from, to).all()).results || [])
      .map((r) => ({ id: r.id, name: r.name || r.username || 'مستخدم محذوف', role: r.role || '', days: Number(r.days) || 0, opens: Number(r.opens) || 0, lastAt: r.last_at || '' }));
  } catch (e) { /* الجدول يُنشأ مع أول فتح — قبله لا بيانات */ }
  return out;
}

/** قراءة الإحصاءات للمدير: إجمالي لكل رابط + تفصيل آخر ٣٠ يوماً */
/* ======================= تحليلات لوحة المالك =======================
    لا نعرف هوية أي زائر: لا نخزّن أي شيء يدل على 'زائر فردي' إلا:
     day + اسم الحدث + بُعد اختياري + رقم.
   لا اسم عميل، ولا رقم جوال، ولا عنوان IP، ولا بصمة جهاز، ولا مُعرّف جلسة،
   ولا محتوى محادثة. لا يوجد في الجدول ما يصلح لربط أي حدث بهوية أحد.
   الأثر قد يكون فقط عددياً-يومياً، ولا يُستخدم للتسويق ولا لتتبّع الأفراد.

الأحداث المسجَّلة قليلة ومقصودة — وكلها أحداث يختارها المضيف حتى نعرف أين يتوقف:
     design_visit     فتح صفحة التصميم
     design_start     بدأ تصميماً جديداً
     design_step      وصل إلى مرحلة (البُعد = رقم المرحلة)
     design_step_exit غادر مرحلة (البُعد = رقم المرحلة)
     design_finish    أكمل التصميم
     whatsapp_click   ضغط زر واتساب
     design_sent      أرسل التصميم
     contact_request  طلب التواصل
   لا نسجّل حركة عنصر صغيرة ولا كل نقرة أداة. */

const ANALYTICS_KEEP_DAYS = 400;   // احتفاظ محدود: صف واحد لكل يوم/حدث/بُعد
/* بُعد نصي قصير ومُطبَّع حتى لا يملأ الجدول من مُدخلات عشوائية */
function analyticsDim(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/[^a-z0-9_.:-]/g, '');
  return s.slice(0, 40);
}

async function ensureAnalytics(env) {
  if (!env.DB) return false;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS analytics_events (day TEXT NOT NULL, name TEXT NOT NULL, dim TEXT NOT NULL DEFAULT \'\', n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, name, dim))').run().catch(ignoreExistsObject);
  return true;
}

/** زيادة عدّاد مجمّع. اسمح فقط بأسماء معرّفة مسبقاً (قائمة بيضاء) وأبعاد قصيرة. */
const ANALYTICS_NAMES = new Set([
  'design_visit', 'design_start', 'design_step', 'design_step_exit', 'design_finish',
  'whatsapp_click', 'design_sent', 'contact_request', 'visit_src',
]);

const ANALYTICS_SERVER_ONLY = new Set(['visit_src']);

/* مصادر الزيارة: رابط لكل قناة (?src=instagram …). الاسم مُطبَّع (حروف لاتينية صغيرة وأرقام و-_، حتى 24)
   ومرادفات شائعة تُوحَّد. بلا src = «مباشر». لا يُخزَّن معه أي شيء عن الزائر — عدّاد مجمّع فقط. */
const VISIT_SRC_ALIASES = { wa: 'whatsapp', whats: 'whatsapp', ig: 'instagram', insta: 'instagram', tt: 'tiktok', snap: 'snapchat', sc: 'snapchat',
  twitter: 'x', fb: 'facebook', maps: 'google', gmaps: 'google', qrcode: 'qr', store: 'qr', showroom: 'qr' };
function visitSource(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
  if (!s) return 'direct';
  return VISIT_SRC_ALIASES[s] || s;
}

async function recordAnalytics(env, request, name, dim) {
  try {
    if (!env.DB || !ANALYTICS_NAMES.has(name)) return;
    const ua = (request.headers.get('user-agent') || '');
    if (!ua || BOT_RE.test(ua)) return;      // نتجاهل الروبوتات كما في الزيارات
    // الجدول قد لا يكون موجوداً بعد: أول زائر بعد النشر يكتب قبل أن يفتح المالك
    // اللوحة، فبدون هذا السطر يفشل الإدراج ويُبتلَع بصمت تضيع كل الأحداث الأولى.
    await ensureAnalytics(env);
    const day = visitDayKey(env);
    const d = analyticsDim(dim);
    const cur = await env.DB.prepare('SELECT n FROM analytics_events WHERE day = ? AND name = ? AND dim = ?').bind(day, name, d).first();
    const next = (Number(cur && cur.n) || 0) + 1;
    await env.DB.prepare('INSERT OR REPLACE INTO analytics_events (day, name, dim, n) VALUES (?, ?, ?, ?)').bind(day, name, d, next).run();
    // تنظيف دوري: العدّاد اليومي يكفي للفترات المطلوبة فلا ينمو الجدول بلا سقف
    await env.DB.prepare('DELETE FROM analytics_events WHERE day < ?').bind(visitDayOffset(env, ANALYTICS_KEEP_DAYS)).run();
  } catch (e) { /* إحصاء لا يعطّل الخدمة */ }
}

/** استقبال حدث تحليلات من الواجهة العامة.
    يتجاهل أي حقل لا يحتاجه: لا اسم ولا جوال ولا مُعرّف. يقبل الاسم والبُعد فقط
    ضمن قائمة بيضاء، فلا يمكن استغلاله لتخزين بيانات شخصية. */
async function analyticsEvent(env, request, body) {
  const name = String((body && body.name) || '');
  const dim = String((body && body.dim) || '');
  if (ANALYTICS_SERVER_ONLY.has(name)) return { ok: true };
  await recordAnalytics(env, request, name, dim);
  return { ok: true };
}

/** قراءة مجمّعة ضمن نطاق. لا تُرجع شيئاً يربط بهوية أحد. */
async function analyticsSum(env, from, to, name) {
  await ensureAnalytics(env);
  let sql = 'SELECT COALESCE(SUM(n),0) AS n FROM analytics_events WHERE name = ?';
  const binds = [name];
  if (from) { sql += ' AND day >= ?'; binds.push(from); }
  if (to) { sql += ' AND day <= ?'; binds.push(to); }
  const r = await env.DB.prepare(sql).bind(...binds).first();
  return Number(r && r.n) || 0;
}

/** تجميع الأبعاد: مصفوفة { dim, n } مرتّبة تنازلياً. */
async function analyticsByDim(env, from, to, name, limit = 20) {
  await ensureAnalytics(env);
  let sql = 'SELECT dim, COALESCE(SUM(n),0) AS n FROM analytics_events WHERE name = ?';
  const binds = [name];
  if (from) { sql += ' AND day >= ?'; binds.push(from); }
  if (to) { sql += ' AND day <= ?'; binds.push(to); }
  sql += ' GROUP BY dim ORDER BY n DESC, dim ASC LIMIT ?';
  binds.push(Number(limit) || 20);
  const r = await env.DB.prepare(sql).bind(...binds).all();
  return (r.results || []).map((x) => ({ dim: x.dim, n: Number(x.n) || 0 }));
}

/** سلسلة يومية لحث حدث (للرسوم البيانية). */
async function analyticsDaily(env, from, to, names) {
  await ensureAnalytics(env);
  const list = names && names.length ? names : ['design_start', 'design_finish'];
  const ph = list.map(() => '?').join(',');
  let sql = 'SELECT day, name, COALESCE(SUM(n),0) AS n FROM analytics_events WHERE name IN (' + ph + ')';
  const binds = list.slice();
  if (from) { sql += ' AND day >= ?'; binds.push(from); }
  if (to) { sql += ' AND day <= ?'; binds.push(to); }
  sql += ' GROUP BY day, name';
  const r = await env.DB.prepare(sql).bind(...binds).all();
  return (r.results || []).map((x) => ({ day: x.day, name: x.name, n: Number(x.n) || 0 }));
}

/** متوسط مدة التصميم بالدقائق، من created_at إلى updated_at للتصاميم المكتملة. */
async function analyticsAvgDurationMin(env, from, to) {
  let sql = "SELECT AVG((julianday(updated_at) - julianday(created_at)) * 24 * 60) AS m FROM customer_designs WHERE updated_at IS NOT NULL AND status != 'draft'";
  const binds = [];
  if (from) { sql += ' AND date(created_at) >= ?'; binds.push(from); }
  if (to) { sql += ' AND date(created_at) <= ?'; binds.push(to); }
  const r = await env.DB.prepare(sql).bind(...binds).first();
  /* Number(null) = 0 — لوحوّلنا النقص إلى صفر لعرضنا مدةً مُختلقة. غياب البيانات
      فلا تُعرض 'لا بيانات' (null) ولا 'صفر'. */
  if (!r || r.m === null || r.m === undefined) return null;
  const m = Number(r.m);
  return Number.isFinite(m) && m >= 0 ? Math.round(m) : null;
}

/** مسار التحويل: زيارة ← بدء ← إكمال ← واتساب ← طلب مؤكد.
    لا نسبة لمن لم يبدأ. 'الزيارة' = من رأى الصفحة دون بدء تصميم. */
async function analyticsFunnel(env, from, to) {
  const visits = await analyticsSum(env, from, to, 'design_visit');
  const started = await analyticsSum(env, from, to, 'design_start');
  const finished = await analyticsSum(env, from, to, 'design_finish');
  const wa = await analyticsSum(env, from, to, 'whatsapp_click');
  const sent = await analyticsSum(env, from, to, 'design_sent');
  /* الطلب المؤكد من جدول customer_designs عبر order_id (ربط فعلي موجود). */
  let ordersSql = 'SELECT COUNT(DISTINCT id) AS n FROM customer_designs WHERE order_id IS NOT NULL';
  const ob = [];
  if (from) { ordersSql += ' AND date(created_at) >= ?'; ob.push(from); }
  if (to) { ordersSql += ' AND date(created_at) <= ?'; ob.push(to); }
  const orow = await env.DB.prepare(ordersSql).bind(...ob).first();
  const orders = Number(orow && orow.n) || 0;
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
  return {
    steps: [
      { key: 'visit', label: 'زيارة', n: visits, rate: null },
      { key: 'start', label: 'بدء تصميم', n: started, rate: pct(started, visits) },
      { key: 'finish', label: 'إكمال التصميم', n: finished, rate: pct(finished, started) },
      /* واتساب والإرسال مقامُهما من بدأ التصميم لا من أكمله: من يضغط زر واتساب قد
          ولا تُحسب من أكمل فقط — من يضغط واتساب ثم يغلق الموقع لا يصل أبداً إلى 100%. */
      { key: 'whatsapp', label: 'ضغط واتساب', n: wa, rate: pct(wa, started) },
      { key: 'sent', label: 'إرسال التصميم', n: sent, rate: pct(sent, started) },
      { key: 'order', label: 'طلب مؤكد', n: orders, rate: pct(orders, started) },
    ],
    note: 'النسب مقامها "من بدأ التصميم" لا "من أكمله". "ضغط واتساب" لكل من بدأ لا لمن أكمل.',
  };
}

/** تفضيلات التصميم المجمّعة من حقول design المخزّنة أصلاً. */
async function analyticsDesignPrefs(env, from, to, limit = 12) {
  let sql = "SELECT design FROM customer_designs WHERE design IS NOT NULL AND design != ''";
  const binds = [];
  if (from) { sql += ' AND date(created_at) >= ?'; binds.push(from); }
  if (to) { sql += ' AND date(created_at) <= ?'; binds.push(to); }
  const rows = await env.DB.prepare(sql).bind(...binds).all();
  const agg = {
    designs: 0, rooms: {}, walls: {}, sofaKinds: {}, accKinds: {},
    pieceCountSum: 0, pieceCountN: 0, sofaDepth: {}, accent: {},
  };
  for (const r of (rows.results || [])) {
    let d = null;
    try { d = JSON.parse(r.design); } catch (_) { continue; }
    if (!d || typeof d !== 'object') continue;
    agg.designs++;
    const walls = Array.isArray(d.walls) ? d.walls : [];
    agg.walls[String(walls.length || 0)] = (agg.walls[String(walls.length || 0)] || 0) + 1;
    const rd = d.roomDims || null;
    if (rd && Number.isFinite(+rd.w) && Number.isFinite(+rd.h)) {
      const k = round1(+rd.w) + '×' + round1(+rd.h);
      agg.rooms[k] = (agg.rooms[k] || 0) + 1;
    }
    const pieces = Array.isArray(d.pieces) ? d.pieces : [];
    let nSofa = 0;
    for (const p of pieces) {
      if (!p || typeof p !== 'object') continue;
      if (p.kind === 'sofa') {
        nSofa++;
        const sk = String(p.seating || 'floor');
        agg.sofaKinds[sk] = (agg.sofaKinds[sk] || 0) + 1;
        if (Number.isFinite(+p.h)) {
          const dp = String(round1(+p.h));
          agg.sofaDepth[dp] = (agg.sofaDepth[dp] || 0) + 1;
        }
      } else if (p.kind === 'acc' && p.itemId) {
        agg.accKinds[String(p.itemId)] = (agg.accKinds[String(p.itemId)] || 0) + 1;
      }
    }
    if (nSofa > 0) { agg.pieceCountSum += nSofa; agg.pieceCountN++; }
  }
  const top = (obj) => Object.keys(obj).map((dim) => ({ dim, n: obj[dim] })).sort((a, b) => b.n - a.n).slice(0, limit);
  return {
    designs: agg.designs,
    rooms: top(agg.rooms),
    walls: top(agg.walls),
    sofaKinds: top(agg.sofaKinds),
    accKinds: top(agg.accKinds),
    sofaDepth: top(agg.sofaDepth),
    avgSofaPieces: agg.pieceCountN ? Math.round((agg.pieceCountSum / agg.pieceCountN) * 10) / 10 : null,
    avgSofaPiecesSample: agg.pieceCountN,
  };
}

function round1(n) { return Math.round(Number(n) * 10) / 10; }

/** متابعة الطلبات: مراحل الطلب من جدول orders + أسباب الخسارة المسجّلة داخلياً فقط. */
async function analyticsOrders(env, from, to) {
  let sql = 'SELECT data, status, created_at FROM orders';
  const binds = [];
  const where = [];
  if (from) { where.push('date(created_at) >= ?'); binds.push(from); }
  if (to) { where.push('date(created_at) <= ?'); binds.push(to); }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  const rows = await env.DB.prepare(sql).bind(...binds).all();
  const byStatus = {};
  const lossReasons = {};
  let total = 0;
  for (const r of (rows.results || [])) {
    total++;
    const st = String(r.status || 'unknown');
    byStatus[st] = (byStatus[st] || 0) + 1;
    let d = null;
    try { d = JSON.parse(r.data); } catch (_) { /* قد لا يكون JSON */ }
    /* أسباب الخسارة إن سجّلها الموظف داخل الطلب — لا نطلبها من العميل */
    const reason = d && (d.lossReason || d.lostReason || (d.lost && d.lost.reason));
    if (reason) {
      const k = String(reason).slice(0, 60);
      lossReasons[k] = (lossReasons[k] || 0) + 1;
    }
  }
  const top = (obj) => Object.keys(obj).map((dim) => ({ dim, n: obj[dim] })).sort((a, b) => b.n - a.n);
  return { total, byStatus: top(byStatus), lossReasons: top(lossReasons), lossReasonsAvailable: top(lossReasons).length > 0 };
}

/**
 * لوحة التحليلات للمدير فقط. تتضمّن كل المؤشرات وتوضّح ما هو غير متوفر.
 * تعتمد على مصادر موجودة فعلياً في النظام ولا تخترع أي رقم.
 */
async function ownerAnalytics(env, query) {
  const today = visitDayKey(env);
  const range = String(query.get('range') || 'd30');
  let from = visitDayOffset(env, 29), to = today;
  if (range === 'd7') from = visitDayOffset(env, 6);
  else if (range === 'd') from = today;
  else if (range === 'm') { const d = new Date(); from = visitDayKeyOf(env, new Date(d.getFullYear(), d.getMonth(), 1)); }
  else if (range === 'custom') {
    const f = String(query.get('from') || ''), t = String(query.get('to') || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(f)) from = f;
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) to = t;
  }

  // الزوار والزيارات من جدول الزوار القائم (مصدر موثوق قائم)
  const visRow = await env.DB.prepare(
    'SELECT COALESCE(SUM(CASE WHEN day >= ? AND day <= ? THEN n ELSE 0 END),0) AS visits FROM link_visits WHERE ' + VISIT_LINK_SQL
  ).bind(from, to).first();
  const uvRow = await env.DB.prepare(
    'SELECT COUNT(*) AS u FROM link_visitors WHERE day >= ? AND day <= ? AND ' + VISIT_LINK_SQL
  ).bind(from, to).first();

  const daily = await analyticsDaily(env, from, to, ['design_start', 'design_finish']);
  const funnel = await analyticsFunnel(env, from, to);
  const stepReached = await analyticsByDim(env, from, to, 'design_step', 10);
  const stepExit = await analyticsByDim(env, from, to, 'design_step_exit', 10);
  const prefs = await analyticsDesignPrefs(env, from, to, 12);
  const orders = await analyticsOrders(env, from, to);
  const avgDur = await analyticsAvgDurationMin(env, from, to);
  /* تقرير «زيارات الموقع»: الزيارات لكل يوم ولكل صفحة، والزوار الفريدون لكل يوم عبر الصفحتين معاً
     (بصمة الزائر مشتقة من اليوم والجهاز لا من الصفحة، فـ COUNT(DISTINCT fp) لا يعدّ الجهاز مرتين).
     بصمات الزوار تُحذف بعد 40 يوماً (recordVisit) فالأيام الأقدم لها زيارات بلا عدد زوار. */
  const sources = await analyticsSources(env, from, to);
  let visitsDaily = [], visitorsDaily = [];
  try {
    visitsDaily = ((await env.DB.prepare('SELECT day, link, COALESCE(SUM(n),0) AS n FROM link_visits WHERE day >= ? AND day <= ? AND ' + VISIT_LINK_SQL + ' GROUP BY day, link').bind(from, to).all()).results || [])
      .map((r) => ({ day: r.day, link: r.link, n: Number(r.n) || 0 }));
    visitorsDaily = ((await env.DB.prepare('SELECT day, COUNT(DISTINCT fp) AS u FROM link_visitors WHERE day >= ? AND day <= ? AND ' + VISIT_LINK_SQL + ' GROUP BY day').bind(from, to).all()).results || [])
      .map((r) => ({ day: r.day, u: Number(r.u) || 0 }));
  } catch (e) { /* الجداول تُنشأ مع أول زيارة — قبلها لا بيانات */ }
  const staff = await staffVisits(env, from, to);

  return {
    ok: true,
    range, from, to, tzOffsetMin: visitTzOffset(env),
    staffDaily: staff.daily,
    staffByUser: staff.byUser,
    /* مؤشرات متاحة فعلاً */
    visits: Number(visRow && visRow.visits) || 0,
    uniqueVisitors: Number(uvRow && uvRow.u) || 0,
    avgDesignMin: avgDur,
    funnel,
    daily,
    stepReached,
    stepExit,
    prefs,
    orders,
    visitsDaily,
    visitorsDaily,
    sources,
    visitorsKeptFrom: visitDayOffset(env, 40),
    links: VISIT_LINKS,
    /* توثيق الفجوات: أرقام غير متاحة، لا نعرض لها قيماً */
    unavailable: {
      referrer: 'مصدر الزيارة غير متوفر — لا نخزّن عنوان المُحيل ولا مُعرّف Cloak.',
      whatsappSent: 'لا نعرف إن كانت رسالة واتساب أُرسلت فعلاً — نسجّل ضغطة الزر فقط.',
      revenue: 'قيمة المبيعات تُقرأ من الطلبات الموثّقة فقط.',
      deviceFingerprint: 'لا بصمة جهاز ولا تتبّع أفراد في التحليلات.',
    },
  };
}
/** لكل مصدر: الزيارات (visit_src) + التصاميم المبدوءة والمكتملة وطلبات التواصل والطلبات المؤكدة ومبيعاتها (من الصفوف
    الفعلية: customer_designs.src والطلب المرتبط بها). التصاميم تُنسب بيوم إنشائها. قاعدة بلا العمود بعد ← زيارات فقط. */
async function analyticsSources(env, from, to) {
  const out = new Map();
  const get = (k) => { if (!out.has(k)) out.set(k, { src: k, visits: 0, started: 0, finished: 0, contact: 0, orders: 0, revenue: 0 }); return out.get(k); };
  for (const r of await analyticsByDim(env, from, to, 'visit_src', 60)) get(r.dim || 'direct').visits += r.n;
  try {
    const d = await env.DB.prepare(`SELECT COALESCE(src, 'direct') AS src, COUNT(*) AS started,
        SUM(CASE WHEN status != 'draft' THEN 1 ELSE 0 END) AS finished,
        SUM(CASE WHEN contact_requested = 1 THEN 1 ELSE 0 END) AS contact,
        SUM(CASE WHEN order_id IS NOT NULL THEN 1 ELSE 0 END) AS orders
      FROM customer_designs WHERE date(created_at) >= ? AND date(created_at) <= ? GROUP BY COALESCE(src, 'direct')`).bind(from, to).all();
    for (const r of (d.results || [])) { const e = get(r.src); e.started = Number(r.started) || 0; e.finished = Number(r.finished) || 0; e.contact = Number(r.contact) || 0; e.orders = Number(r.orders) || 0; }
    const o = await env.DB.prepare(`SELECT COALESCE(d.src, 'direct') AS src, o.data AS data, o.status AS status FROM customer_designs d JOIN orders o ON o.id = d.order_id
      WHERE date(d.created_at) >= ? AND date(d.created_at) <= ?`).bind(from, to).all();
    for (const r of (o.results || [])) {
      if (r.status === 'cancelled' || r.status === 'quote') continue;   // الملغي وعرض السعر ليسا بيعاً
      const x = safeParse(r.data, {}) || {};
      get(r.src).revenue += Number(x.total) || 0;
    }
  } catch (e) { /* العمود src لم يُضف بعد */ }
  return [...out.values()].map((e) => ({ ...e, revenue: Math.round(e.revenue * 100) / 100 })).sort((a, b) => b.visits - a.visits || b.orders - a.orders);
}

function visitDayKeyOf(env, d) {
  const off = visitTzOffset(env);
  const t = new Date(d.getTime() + off * 60000);
  return t.toISOString().slice(0, 10);
}


/** إحصاءات الروابط للمدير — ثلاثة نطاقات زمنية واضحة، كلها بتوقيت المحل:
    اليوم / آخر ٧ أيام / آخر ٣٠ يوماً. لكل نطاق رقمان مستقلان:
    'الزيارات' (مجموع مرات الفتح) و'الزوار' (عدد البصمات الفريدة في اليوم).
    لا أرقام وهمية: كل قيمة مجموع فعلي من السجلات، وغياب البيانات يعطي صفراً. */
/** إحصاءات الروابط للمدير — ثلاثة نطاقات زمنية واضحة، كلها بتوقيت المحل:
    اليوم / آخر ٧ أيام / آخر ٣٠ يوماً. لكل نطاق رقمان مستقلان:
    'الزيارات' (مجموع مرات الفتح) و'الزوار' (عدد البصمات الفريدة في اليوم).
    لا أرقام وهمية: كل قيمة مجموع فعلي من السجلات وغياب البيانات = صفر. */
async function linkVisits(env) {
  const today = visitDayKey(env);
  const d7 = visitDayOffset(env, 6);    // اليوم + ٦ أيام سابقة = ٧ أيام تقويمية
  const d30 = visitDayOffset(env, 29);  // اليوم + ٢٩ يوماً سابقاً = ٣٠ يوماً تقويمية
  const vis = await env.DB.prepare(
    `SELECT link,
       COALESCE(SUM(CASE WHEN day = ? THEN n ELSE 0 END), 0) AS today_n,
       COALESCE(SUM(CASE WHEN day >= ? THEN n ELSE 0 END), 0) AS d7_n,
       COALESCE(SUM(CASE WHEN day >= ? THEN n ELSE 0 END), 0) AS d30_n,
       COALESCE(SUM(n), 0) AS all_n
     FROM link_visits WHERE ${VISIT_LINK_SQL} GROUP BY link`).bind(today, d7, d30).all();
  const uq = await env.DB.prepare(
    `SELECT link,
       COALESCE(SUM(CASE WHEN day = ? THEN 1 ELSE 0 END), 0) AS today_u,
       COALESCE(SUM(CASE WHEN day >= ? THEN 1 ELSE 0 END), 0) AS d7_u,
       COALESCE(SUM(CASE WHEN day >= ? THEN 1 ELSE 0 END), 0) AS d30_u
     FROM link_visitors WHERE day >= ? AND ${VISIT_LINK_SQL} GROUP BY link`).bind(today, d7, d30, d30).all();
  const days = await env.DB.prepare('SELECT day, link, SUM(n) AS n FROM link_visits WHERE day >= ? AND ' + VISIT_LINK_SQL + ' GROUP BY day, link').bind(d30).all();
  const blank = () => ({ today: { visits: 0, visitors: 0 }, d7: { visits: 0, visitors: 0 }, d30: { visits: 0, visitors: 0 }, all: 0, days: [] });
  const byLink = {};
  for (const r of (vis.results || [])) {
    const k = byLink[r.link] || (byLink[r.link] = blank());
    k.today.visits = Number(r.today_n) || 0;
    k.d7.visits = Number(r.d7_n) || 0;
    k.d30.visits = Number(r.d30_n) || 0;
    k.all = Number(r.all_n) || 0;
  }
  for (const r of (uq.results || [])) {
    const k = byLink[r.link] || (byLink[r.link] = blank());
    k.today.visitors = Number(r.today_u) || 0;
    k.d7.visitors = Number(r.d7_u) || 0;
    k.d30.visitors = Number(r.d30_u) || 0;
  }
  for (const r of (days.results || [])) {
    const k = byLink[r.link] || (byLink[r.link] = blank());
    k.days.push({ day: r.day, n: Number(r.n) || 0 });
  }
  for (const k of Object.keys(byLink)) byLink[k].days.sort((a, b) => (a.day < b.day ? -1 : 1));
  /* إجمالي الزوار عبر الصفحتين معاً: الجهاز الذي فتح الصفحتين في يوم واحد زائر واحد (بصمته لا تتبع الصفحة)
     — جمع زوار كل صفحة كان يعدّه مرتين */
  const tu = await env.DB.prepare(
    `SELECT COUNT(DISTINCT CASE WHEN day = ? THEN day || '|' || fp END) AS today_u,
       COUNT(DISTINCT CASE WHEN day >= ? THEN day || '|' || fp END) AS d7_u,
       COUNT(DISTINCT day || '|' || fp) AS d30_u
     FROM link_visitors WHERE day >= ? AND ${VISIT_LINK_SQL}`).bind(today, d7, d30).first();
  const totals = { today: { visitors: Number(tu && tu.today_u) || 0 }, d7: { visitors: Number(tu && tu.d7_u) || 0 }, d30: { visitors: Number(tu && tu.d30_u) || 0 } };
  let sources = [];
  try { sources = await analyticsByDim(env, d30, today, 'visit_src', 12); } catch (_) { /* لا أحداث بعد */ }
  // فتح الموظفين للتطبيق: عدد الموظفين المختلفين ومرات الفتح لكل فترة + تفصيل آخر ٣٠ يوماً لكل موظف
  const sv = await staffVisits(env, d30, today);
  const sum = (since) => { let opens = 0; for (const d of sv.daily) if (d.day >= since) opens += d.opens; return opens; };
  const staffUsers = async (since) => { try { const r = await env.DB.prepare('SELECT COUNT(DISTINCT user_id) AS u FROM staff_visits WHERE day >= ? AND day <= ?').bind(since, today).first(); return Number(r && r.u) || 0; } catch (_) { return 0; } };
  const staff = {
    today: { users: await staffUsers(today), opens: sum(today) },
    d7: { users: await staffUsers(d7), opens: sum(d7) },
    d30: { users: await staffUsers(d30), opens: sum(d30) },
    byUser: sv.byUser,
  };
  return {
    ok: true, links: VISIT_LINKS, byLink, totals, sources, today, staff,
    tzOffsetMin: visitTzOffset(env),
    periods: { today: 'اليوم', d7: 'آخر ٧ أيام', d30: 'آخر ٣٠ يوماً' },
    note: 'الزيارات = كل فتح للصفحة. الزوار = بصمة جهاز واحدة في اليوم (لا تُحتسب مرتين). الروبوتات والطلبات بلا متصفح مستبعدة.',
  };
}



async function listUsers(env, actor) {
  const r = await env.DB.prepare('SELECT id, username, name, role, active, created_at, parent_id, rate, parent_rate FROM users ORDER BY created_at').all();
  const ownerId = ownerIdOf(env);
  // أرقام واتساب المرتبطة تظهر فقط لمن يملك صلاحية عرض إشعارات واتساب
  const wa = actor && waCan(actor, 'view') ? await waUsersInfo(env).catch(() => new Map()) : null;
  return r.results.map((u) => ({
    ...(wa ? { wa: wa.get(u.id) || null } : {}),
    id: u.id, username: u.username, name: u.name, role: u.role, active: !!u.active, createdAt: u.created_at,
    isOwner: !!ownerId && String(u.id) === ownerId && u.role === 'admin',
    parentId: u.parent_id || null,
    rate: u.rate == null ? null : Number(u.rate),
    parentRate: u.parent_rate == null ? null : Number(u.parent_rate),
  }));
}

async function saveUser(env, me, body, myToken) {
  const name = String(body.name || '').trim();
  const username = String(body.username || '').trim();
  const role = body.role === 'admin' ? 'admin' : body.role === 'staff' ? 'staff' : body.role === 'mandoub' ? 'mandoub' : null;
  const active = body.active !== false;
  const password = body.password ? String(body.password) : '';
  let parentId = body.parentId || null;
  let rate = body.rate == null || body.rate === '' ? null : Math.max(0, Math.min(100, Number(body.rate)));
  let parentRate = body.parentRate == null || body.parentRate === '' ? null : Math.max(0, Math.min(100, Number(body.parentRate)));
  if (!name || !username) throw new HttpError(400, 'الاسم واسم المستخدم مطلوبان');
  if (!role) throw new HttpError(400, 'دور غير صالح');

  /* حماية المالك والمديرين (في الخادم، لا الواجهة):
     - دور «مدير» (إنشاءً أو ترقيةً) وأي تعديل على حساب مدير قائم — كلمة مرور أو تفعيل أو دور
       أو اسم — للمالك وحده؛ فلا يصنع مدير عادي مديراً بديلاً ولا يستولي على حساب مدير.
     - المالك نفسه لا يُخفَّض دوره ولا يُعطَّل عبر العمليات العادية (حتى بطلب منه).
     - نسب العمولة وشجرة المناديب للمالك وحده: غيره يحتفظ بالقيم المخزّنة. */
  const ownerId = ownerIdOf(env);
  const actorIsOwner = me && me.isOwner === true;
  let existing = null;
  if (body.id) {
    existing = await env.DB.prepare('SELECT id, role, active, parent_id, rate, parent_rate FROM users WHERE id = ?').bind(body.id).first();
    if (!existing) throw new HttpError(404, 'المستخدم غير موجود');
  }
  if (existing && ownerId && String(existing.id) === ownerId) {
    if (!actorIsOwner) throw new HttpError(403, 'حساب مالك النظام لا يعدّله غيره');
    if (role !== 'admin' || !active) throw new HttpError(400, 'مالك النظام لا يُخفَّض دوره ولا يُعطَّل');
  }
  if (!actorIsOwner && (role === 'admin' || (existing && existing.role === 'admin'))) {
    throw new HttpError(403, 'إنشاء المديرين وتعديل حساباتهم لمالك النظام وحده');
  }
  if (!actorIsOwner) {
    parentId = existing ? (existing.parent_id || null) : null;
    rate = existing ? (existing.rate == null ? null : Number(existing.rate)) : null;
    parentRate = existing ? (existing.parent_rate == null ? null : Number(existing.parent_rate)) : null;
  }
  // سلامة شجرة المناديب (server-side ولا يعتمد على الواجهة): لا أب ذاتي، لا دورة، لا أب مجهول
  if (parentId) {
    if (body.id && parentId === body.id) throw new HttpError(400, 'لا يمكن أن يكون المستخدم أباً لنفسه');
    const prow = await env.DB.prepare('SELECT parent_id FROM users WHERE id = ?').bind(parentId).first();
    if (!prow) throw new HttpError(400, 'المندوب الأعلى المحدد غير موجود');
    const seen = new Set([body.id || null, parentId]);
    let cur = prow.parent_id || null, guard = 0;
    while (cur) {
      if (cur === body.id || seen.has(cur)) throw new HttpError(400, 'تعيين الأب هذا يُنشئ دورة في شجرة المناديب');
      seen.add(cur);
      if (++guard > 1000) throw new HttpError(400, 'تعيين الأب هذا يُنشئ دورة في شجرة المناديب');
      const r = await env.DB.prepare('SELECT parent_id FROM users WHERE id = ?').bind(cur).first();
      if (!r) break;
      cur = r.parent_id || null;
    }
  }
  const dup = await env.DB.prepare('SELECT id FROM users WHERE lower(username) = ? AND id IS NOT ?').bind(username.toLowerCase(), body.id || null).first();
  if (dup) throw new HttpError(400, 'اسم المستخدم مستخدم من قبل');

  if (!body.id) {
    validatePassword(password, username);
    const newId = uid();
    const waSt = await waUserLinkStmts(env, me, newId, name, active, body.wa);
    const ins = env.DB.prepare('INSERT INTO users (id, username, name, password_hash, role, active, created_at, parent_id, rate, parent_rate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(newId, username, name, await hashPassword(password), role, active ? 1 : 0, now(), parentId, rate, parentRate);
    if (waSt.length) await env.DB.batch([ins, ...waSt]).catch(waDupErr);
    else await ins.run();
    await pwvSave(env, newId, password);
  } else {
    const admins = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?").bind(body.id).first();
    if (Number(admins.n) === 0 && (role !== 'admin' || !active)) throw new HttpError(400, 'لا يمكن إزالة صلاحية آخر مدير أو إيقافه');
    if (password) validatePassword(password, username);
    const stmts = [];
    if (password) stmts.push(env.DB.prepare('UPDATE users SET name = ?, username = ?, role = ?, active = ?, password_hash = ?, must_change_password = 0, parent_id = ?, rate = ?, parent_rate = ? WHERE id = ?').bind(name, username, role, active ? 1 : 0, await hashPassword(password), parentId, rate, parentRate, body.id));
    else stmts.push(env.DB.prepare('UPDATE users SET name = ?, username = ?, role = ?, active = ?, parent_id = ?, rate = ?, parent_rate = ? WHERE id = ?').bind(name, username, role, active ? 1 : 0, parentId, rate, parentRate, body.id));
    // إنهاء الجلسات الأخرى عند تغيير كلمة المرور أو الإيقاف
    if (password || !active) stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').bind(body.id, myToken || ''));
    stmts.push(...(await waUserLinkStmts(env, me, body.id, name, active, body.wa)));
    await env.DB.batch(stmts).catch(waDupErr);
    if (password) await pwvSave(env, body.id, password);
  }
  // نسبة الموظف/المندوب قد تغيّرت: طلباته غير المصروفة تتبع النسبة الجديدة فوراً
  const commUpdated = body.id ? await refreshUnpaidCommRates(env, [body.id]) : 0;
  return { ok: true, users: await listUsers(env, me), commUpdated };
}

async function deleteUser(env, me, id) {
  if (id === me.id) throw new HttpError(400, 'لا يمكنك حذف حسابك الحالي');
  const ownerId = ownerIdOf(env);
  if (ownerId && String(id) === ownerId) throw new HttpError(400, 'لا يمكن حذف مالك النظام');
  const target = await env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(id).first();
  // حذف أي مدير للمالك وحده
  if (target && target.role === 'admin' && !(me && me.isOwner === true)) throw new HttpError(403, 'حذف المديرين لمالك النظام وحده');
  const admins = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?").bind(id).first();
  if (Number(admins.n) === 0) throw new HttpError(400, 'لا يمكن حذف آخر مدير في النظام');
  const link = (await waUserLinks(env)).find((l) => l.user_id === id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
    // رقم واتساب المرتبط بالحساب يُحذف معه (لا تصل التنبيهات لحساب محذوف)
    ...(link ? [
      env.DB.prepare('DELETE FROM wa_event_recipients WHERE recipient_id = ?').bind(link.recipient_id),
      env.DB.prepare('DELETE FROM wa_recipient_users WHERE recipient_id = ?').bind(link.recipient_id),
      env.DB.prepare('DELETE FROM wa_recipients WHERE id = ?').bind(link.recipient_id),
    ] : []),
    env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id),
  ]);
  await pwvDelete(env, id);
  return { ok: true, users: await listUsers(env, me) };
}

/* ------------------------------ صلاحيات المستخدم التفصيلية (admin) ------------------------------
   تجاوزات لكل مستخدم فوق افتراضيات الدور، مخزّنة في user_permissions.
   - Deny يتقدّم على السماح؛ admin.core لا يُمنح ولا يُسحب (دور فقط).
   - fail-closed: تعذّر القراءة = لا صلاحيات (انظر loadUserPermissions).
   - كل تعديل يُسجَّل في permission_audit (ذرّي مع التنفيذ عبر batch واحد).
   - التغييرات تسري فوراً على الطلبات اللاحقة (تُقرأ الصلاحيات مع كل طلب). */

/** حدود إدارة الصلاحيات: صلاحيات المالك ثابتة (كاملة) لا تُعدَّل، وصلاحيات أي مدير يديرها
    المالك وحده — مدير عادي ممنوح permissions.manage يدير الموظفين والمناديب فقط. */
function assertPermTarget(env, actor, row, writing) {
  const ownerId = ownerIdOf(env);
  if (ownerId && String(row.id) === ownerId) {
    if (writing) throw new HttpError(400, 'صلاحيات مالك النظام كاملة وثابتة — لا تُعدَّل');
    return;
  }
  if (row.role === 'admin' && !(actor && actor.isOwner === true)) throw new HttpError(403, 'صلاحيات المديرين يديرها مالك النظام وحده');
}

/** قراءة صلاحيات مستخدم: الافتراضيات والتجاوزات والفعّالة */
async function getUserPermissions(env, actor, targetId) {
  requirePerm(actor, 'permissions.manage');
  const row = await env.DB.prepare('SELECT id, username, name, role, active FROM users WHERE id = ?').bind(targetId).first();
  if (!row) throw new HttpError(404, 'المستخدم غير موجود');
  assertPermTarget(env, actor, row, false);
  const load = await loadUserPermissions(env, targetId);
  const loadFailed = !(load && load.ok);
  const overrides = (load && load.ok && load.overrides) ? load.overrides : {};
  const defaults = ROLE_PERMISSIONS[row.role] ? [...ROLE_PERMISSIONS[row.role]] : [];
  return {
    ok: true,
    userId: row.id, name: row.name, role: row.role, active: !!row.active,
    permissionsLoadFailed: loadFailed,
    defaults,
    // افتراضيات كل الأدوار: تعرض الواجهة أثر تغيير الدور قبل حفظه (عرض فقط؛ الفرض هنا في الخادم)
    roleDefaults: Object.fromEntries(Object.keys(ROLE_PERMISSIONS).map((r) => [r, [...ROLE_PERMISSIONS[r]]])),
    overrides,
    protected: PROTECTED_ADMIN_PERMISSIONS.slice(),
    adminOnly: ADMIN_ONLY_PERMISSIONS.slice(),
    catalog: Object.keys(PERMISSIONS),
    // للعرض فقط: المالك بصلاحيات كاملة ثابتة، ومن يطلب هل هو المالك (يقرر قفل الإدارية في النافذة)
    targetIsOwner: !!ownerIdOf(env) && String(row.id) === ownerIdOf(env),
    actorIsOwner: actor && actor.isOwner === true,
  };
}

/** استبدال تجاوزات المستخدم بالكامل (ما ليس في القائمة = افتراضي الدور) */
async function saveUserPermissions(env, actor, targetId, body) {
  requirePerm(actor, 'permissions.manage');
  const row = await env.DB.prepare('SELECT id, username, name, role, active FROM users WHERE id = ?').bind(targetId).first();
  if (!row) throw new HttpError(404, 'المستخدم غير موجود');
  assertPermTarget(env, actor, row, true);

  const raw = body && typeof body === 'object' && body.overrides && typeof body.overrides === 'object' ? body.overrides : null;
  if (!raw) throw new HttpError(400, 'صيغة غير صالحة: overrides مطلوبة');

  const clean = {};
  for (const key of Object.keys(raw)) {
    if (!Object.prototype.hasOwnProperty.call(PERMISSIONS, key)) throw new HttpError(400, 'صلاحية غير معروفة: ' + key);
    if (PROTECTED_ADMIN_PERMISSIONS.includes(key)) throw new HttpError(400, 'صلاحية ' + key + ' لا تُمنح ولا تُسحب — تُعطى بالدور فقط');
    const v = raw[key];
    if (!(v === 0 || v === 1 || v === '0' || v === '1' || v === true || v === false)) throw new HttpError(400, 'قيمة غير صالحة للصلاحية: ' + key);
    clean[key] = (v === true || v === 1 || v === '1') ? 1 : 0;
    if (ADMIN_ONLY_PERMISSIONS.includes(key)) {
      // منح الإدارة الكاملة وسحبها لمالك النظام وحده، ومنحها لمدير عادي فقط
      if (!(actor && actor.isOwner === true)) throw new HttpError(403, 'صلاحية ' + key + ' يديرها مالك النظام وحده');
      if (clean[key] === 1 && row.role !== 'admin') throw new HttpError(400, 'صلاحية ' + key + ' للمدير فقط — لا تُمنح لموظف أو مندوب');
    }
  }
  // قفل ذاتي ممنوع: لا يسحب أحدٌ إدارة الصلاحيات من نفسه
  if (actor.id === targetId && clean['permissions.manage'] === 0) {
    throw new HttpError(400, 'لا يمكنك سحب إدارة الصلاحيات من نفسك');
  }

  const before = await loadUserPermissions(env, targetId);
  const beforeMap = (before && before.ok && before.overrides) ? before.overrides : {};
  const t = now();
  const reason = body && body.reason ? String(body.reason).slice(0, 200) : null;
  const stmts = [env.DB.prepare('DELETE FROM user_permissions WHERE user_id = ?').bind(targetId)];
  const changed = [];
  for (const key of Object.keys(clean)) {
    stmts.push(env.DB.prepare('INSERT INTO user_permissions (user_id, permission, value, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)')
      .bind(targetId, key, clean[key], actor.id, t));
    const oldV = Object.prototype.hasOwnProperty.call(beforeMap, key) ? beforeMap[key] : null;
    if (String(oldV) !== String(clean[key])) changed.push({ permission: key, oldValue: oldV, newValue: clean[key] });
  }
  // الصلاحيات التي كانت متجاوزة وأُزيلت = عادت إلى افتراضي الدور
  for (const key of Object.keys(beforeMap)) {
    if (!Object.prototype.hasOwnProperty.call(clean, key)) changed.push({ permission: key, oldValue: beforeMap[key], newValue: 'default' });
  }
  for (const c of changed) {
    stmts.push(env.DB.prepare('INSERT INTO permission_audit (id, at, actor_user_id, actor_name, target_user_id, target_name, change_type, permission, old_value, new_value, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(uid(), t, actor.id, actor.name || '', targetId, row.name, 'permission', c.permission, c.oldValue == null ? null : String(c.oldValue), String(c.newValue), reason));
  }
  await env.DB.batch(stmts);
  return { ok: true, saved: Object.keys(clean).length, changed: changed.length };
}

/** إعادة الصلاحيات إلى افتراضي الدور (مسح كل التجاوزات) */
async function resetUserPermissions(env, actor, targetId, body) {
  requirePerm(actor, 'permissions.manage');
  const row = await env.DB.prepare('SELECT id, username, name, role, active FROM users WHERE id = ?').bind(targetId).first();
  if (!row) throw new HttpError(404, 'المستخدم غير موجود');
  assertPermTarget(env, actor, row, true);
  const before = await loadUserPermissions(env, targetId);
  const beforeMap = (before && before.ok && before.overrides) ? before.overrides : {};
  const t = now();
  const reason = body && body.reason ? String(body.reason).slice(0, 200) : null;
  const stmts = [env.DB.prepare('DELETE FROM user_permissions WHERE user_id = ?').bind(targetId)];
  stmts.push(env.DB.prepare('INSERT INTO permission_audit (id, at, actor_user_id, actor_name, target_user_id, target_name, change_type, permission, old_value, new_value, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(uid(), t, actor.id, actor.name || '', targetId, row.name, 'defaults_restore', null, JSON.stringify(beforeMap), 'default', reason));
  await env.DB.batch(stmts);
  return { ok: true, restored: Object.keys(beforeMap).length };
}

/* ------------------------------ التهيئة الأولى ------------------------------ */
// عند أول تشغيل: إنشاء المستخدم admin / admin إن لم يوجد مستخدمون
/* خطأ "العمود موجود" متوقع عند التهيئة المتزامنة؛ أي خطأ آخر حقيقي ويُرمى */
function ignoreExistsColumn(e) {
  if (/duplicate column|already exists/i.test(String((e && e.message) || e || ''))) return;
  throw e;
}
/* خطأ "الكائن موجود" متوقع أيضاً (جدول/فهرس مُنشأ مسبقاً) */
function ignoreExistsObject(e) {
  if (/already exists/i.test(String((e && e.message) || e || ''))) return;
  throw e;
}
async function ensureSeed(env) {
  // لا يُعاد إلا مرة واحدة (أول تشغيل فقط على قاعدة فارغة)
  if (seeded) {
    try {
      const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
      if (Number(c && c.n) > 0) return;
    } catch (e) { /* fall through to re-seed */ }
    seeded = false;
  }
  if (seeded) return;
  /* جداول القياس تُنشأ أولاً لأنها لا تعتمد على أي جدول آخر: إن فشل أي تعديل
     أعمدة أدناه (قاعدة ناقصة/غير مهيّأة) لا يُسقط إنشاء جدول الزيارات. */
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS link_visits (day TEXT NOT NULL, link TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, link))').run().catch(ignoreExistsObject);
  // جداول وأعمدة جديدة بعد النشر الأول: تُنشأ هنا حتى لا يحتاج صاحب المحل إعادة تشغيل schema.sql
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS login_fail (k TEXT PRIMARY KEY, n INTEGER NOT NULL, first_at TEXT NOT NULL, until TEXT)').run();
  /* ===== تحليلات لوحة المالك =====
      لا نسجّل أي شيء يكشف الهوية — لا ربط بين الحدث وIP أو
     بصمة جهاز. المفتاح مركّب من (يوم، نوع الحدث، البُعد اختياري) والعداد رقم فقط.
     بهذا الشكل لا يمكن ربط أي حدث بهوية عميل من الجدول نفسه إطلاقاً، ولا يمكن
     استخدام البيانات للتسويق، ولا يتجاوز السجل عدداً ثابتاً من الصفوف. */
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS analytics_events (day TEXT NOT NULL, name TEXT NOT NULL, dim TEXT NOT NULL DEFAULT \'\', n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, name, dim))').run().catch(ignoreExistsObject);
  // أعمدة المندوب (هيكل متعدد المستويات ونسب العمولة)
  await env.DB.prepare('ALTER TABLE users ADD COLUMN parent_id TEXT').run().catch(ignoreExistsColumn);
  await env.DB.prepare('ALTER TABLE users ADD COLUMN rate REAL').run().catch(ignoreExistsColumn);
  await env.DB.prepare('ALTER TABLE users ADD COLUMN parent_rate REAL').run().catch(ignoreExistsColumn);
  // إجبار تغيير كلمة المرور للحسابات الجديدة فقط: الافتراضي = 0
  await env.DB.prepare('ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0').run().catch(ignoreExistsColumn);
  // مصدر زيارة العميل لكل تصميم (?src=…): عمود نصي اختياري — لا يمس بيانات قائمة (الصفوف القديمة = NULL = «مباشر»)
  await env.DB.prepare('ALTER TABLE customer_designs ADD COLUMN src TEXT').run().catch(ignoreExistsColumn);
  // ربط مستلمي واتساب بالمستخدمين (الهجرة 006) — جدول جديد مستقل، لا يمس الجداول القائمة
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS wa_recipient_users (recipient_id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE)').run().catch(ignoreExistsObject);
  // بوابة العميل: جدول مستقل تماماً عن الطلبات والمستخدمين (idempotent وآمن للتكرار)
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS customer_designs (id TEXT PRIMARY KEY, public_no INTEGER UNIQUE, token TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'draft', design TEXT NOT NULL, customer_name TEXT, customer_phone TEXT, contact_requested INTEGER NOT NULL DEFAULT 0, order_id TEXT, order_number INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT)").run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS designs_token_idx ON customer_designs(token)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS designs_public_idx ON customer_designs(public_no)').run();
  await env.DB.prepare("INSERT OR IGNORE INTO counters (key, value) VALUES ('design_no', 26000126)").run();
  // إدراج مشروط لا متزامن آمن: طلبان باردان معاً لا ينتجان مديرين مكررين ولا خطأ
  const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  if (Number(c.n) === 0) {
    // كلمة المرور المؤقتة: تُؤخذ من البيئة لا من الكود، وتُلزم بالتغيير عند أول دخول (ADMIN_INIT_PASSWORD).
    // لا تُنشأ كلمة مرور افتراضية إطلاقاً؛ وغيابها يترك النظام بلا مدير حتى يضبطه المالك.
    const initPassword = env && env.ADMIN_INIT_PASSWORD ? String(env.ADMIN_INIT_PASSWORD) : null;
    if (initPassword) {
      validatePassword(initPassword);
      await env.DB.prepare(`INSERT INTO users (id, username, name, password_hash, role, active, created_at, must_change_password)
        SELECT ?, ?, ?, ?, ?, 1, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM users)`)
        .bind(uid(), 'admin', 'مدير النظام', await hashPassword(initPassword), 'admin', now()).run();
    }
  }
  seeded = true;
}

/* ------------------------------ كلمات المرور (PBKDF2) ------------------------------ */
const DEFAULT_ITER = 100000; // Cloudflare Workers limit: crypto.subtle.deriveBits(PBKDF2) max 100000 iterations

/* كلمات المرور الشائعة ممنوعة — قائمة الحظر تغطي الأشهر عالمياً. */
const COMMON_PASSWORDS = new Set([
  '123456','password','admin','12345678','qwerty','123456789','12345','1234567890','111111','123123',
  'abc123','password1','iloveyou','welcome','monkey','dragon','football','shadow','master','michael',
  'superman','qazwsx','trustno1','batman','letmein','000000','654321','7777777','987654321',
  'qwertyuiop','asdfghjkl','zxcvbnm','pass','root','toor','administrator','guest','user','test','demo',
  '1234','1234567','ali','ahmed','mohammed','saudi','riyadh','majlis','asalh','najd',
]);

function validatePassword(password, username) {
  if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, 'كلمة المرور يجب ألا تقل عن 8 أحرف');
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) throw new HttpError(400, 'كلمة المرور شائعة جداً — اختر غيرها');
  if (username && lower === String(username).toLowerCase()) throw new HttpError(400, 'لا يجوز أن تكون كلمة المرور هي اسم المستخدم');
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, DEFAULT_ITER);
  return `pbkdf2$${DEFAULT_ITER}$${b64(salt)}$${b64(hash)}`;
}
async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iter = Number(parts[1]) || DEFAULT_ITER;
  if (iter > 100000) return false; // Cloudflare Workers limit: cannot verify >100000 iterations
  const hash = await pbkdf2(password, unb64(parts[2]), iter);
  return timingSafeEqual(b64(hash), parts[3]);
}

/* ترقية تجزئة كلمة المرور عند الدخول: تُحدَّث الخوارزمية دون تغيير كلمة المرور نفسها. */
async function maybeUpgradePassword(env, userId, password, stored) {
  const parts = String(stored || '').split('$');
  const storedIter = parts.length === 4 && parts[0] === 'pbkdf2' ? Number(parts[1]) || DEFAULT_ITER : DEFAULT_ITER;
  if (storedIter < DEFAULT_ITER && storedIter <= 100000) {
    await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(password), userId).run();
  }
}

async function changePassword(env, user, myToken, body) {
  const currentPassword = String(body.currentPassword || '');
  const newPassword = String(body.newPassword || '');
  if (!currentPassword || !newPassword) throw new HttpError(400, 'أدخل كلمة المرور الحالية والجديدة');
  const u = await env.DB.prepare('SELECT id, username, password_hash FROM users WHERE id = ?').bind(user.id).first();
  if (!u || !(await verifyPassword(currentPassword, u.password_hash))) throw new HttpError(401, 'كلمة المرور الحالية غير صحيحة');
  validatePassword(newPassword, u.username);
  const t = now();
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').bind(await hashPassword(newPassword), u.id),
    // إنهاء الجلسات الأخرى عند تغيير كلمة المرور؛ الجلسة الحالية تبقى
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').bind(u.id, myToken || ''),
  ]);
  await pwvSave(env, u.id, newPassword);
  return { ok: true };
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* استرداد حساب مالك النظام عند فقدان الوصول — بلا أي سر في الكود:
   1) صاحب حساب Cloudflare يضبط Secret مؤقتاً OWNER_RECOVERY_CODE (16 حرفاً فأكثر يختارها).
   2) POST /api/owner/recover { code, newPassword }: يعيد كلمة مرور المالك وحده (المعرّف من
      OWNER_USER_ID)، ويعيد تفعيله ودوره مديراً، وينهي كل جلساته.
   3) كل رمز يُقبل مرة واحدة (تُحفظ بصمته في counters)، والمحاولات محدودة كالدخول.
   4) يُحذف الـ Secret بعد الاستخدام. بلا السرّين معاً المسار غير موجود (404). */
async function ownerRecover(env, body, request) {
  const ownerId = ownerIdOf(env);
  const secret = env && env.OWNER_RECOVERY_CODE != null ? String(env.OWNER_RECOVERY_CODE) : '';
  if (!ownerId || secret.length < 16) throw new HttpError(404, 'المسار غير موجود');
  const ip = (request && request.headers.get('CF-Connecting-IP')) || '';
  const keys = ['recover:owner'].concat(ip ? ['recover:ip:' + ip] : []);
  const mins = await loginLocked(env, keys);
  if (mins) throw new HttpError(429, `محاولات كثيرة — أعد المحاولة بعد ${mins} دقيقة`);
  const given = await sha256Hex(String((body && body.code) || ''));
  const expected = await sha256Hex(secret);
  if (!timingSafeEqual(given, expected)) { await loginFailed(env, keys); throw new HttpError(403, 'رمز الاسترداد غير صحيح'); }
  const usedKey = 'owner_recovery:' + expected;
  const used = await env.DB.prepare('SELECT value FROM counters WHERE key = ?').bind(usedKey).first();
  if (used) throw new HttpError(410, 'هذا الرمز استُخدم من قبل — اضبط رمزاً جديداً في Cloudflare');
  const owner = await env.DB.prepare('SELECT id, username FROM users WHERE id = ?').bind(ownerId).first();
  if (!owner) throw new HttpError(400, 'حساب المالك المحدد في OWNER_USER_ID غير موجود');
  const newPassword = String((body && body.newPassword) || '');
  validatePassword(newPassword, owner.username);
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ?, must_change_password = 0, active = 1, role = 'admin' WHERE id = ?").bind(await hashPassword(newPassword), ownerId),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(ownerId),
    env.DB.prepare('INSERT INTO counters (key, value) VALUES (?, 1)').bind(usedKey),
    ...keys.map((k) => env.DB.prepare('DELETE FROM login_fail WHERE k = ?').bind(k)),
  ]);
  await pwvSave(env, ownerId, newPassword);
  return { ok: true, username: owner.username };
}

/* استيراد فواتير المشتريات بلا جلسة دخول — لإدخال بيانات الفواتير نيابة عن المالك دون رفعها للمستودع العام:
   1) يُضبط Secret مؤقت PURCHASE_IMPORT_KEY (32 حرفاً فأكثر) على الـ Worker.
   2) POST /api/purchases/import-key بالترويسة X-Import-Key والجسم { purchases: [...] } (نفس ملف الاستيراد).
      يربط كل بند (قماش/إسفنج/خشب/إكسسوار) بصنفه برمز المورد، أو يُنشئ صنفاً مخفياً بسعر جملته (price 0)،
      ويحدّث سعر الجملة لأحدث فاتورة، ثم يحفظ الفواتير (بلا تكرار: المورد + رقم الفاتورة) باسم المالك.
   3) يُحذف الـ Secret بعد الاستخدام. بلا المفتاح المسار غير موجود (404)، والمحاولات الخاطئة محدودة. */
/** التحقق من المفتاح المؤقت PURCHASE_IMPORT_KEY (ترويسة X-Import-Key): بلا Secret ⇒ 404، والمحاولات الخاطئة محدودة */
async function checkImportKey(env, request) {
  const secret = env && env.PURCHASE_IMPORT_KEY != null ? String(env.PURCHASE_IMPORT_KEY) : '';
  if (secret.length < 32 || !ownerIdOf(env)) throw new HttpError(404, 'المسار غير موجود');
  const ip = (request && request.headers.get('CF-Connecting-IP')) || '';
  const keys = ['pimport:all'].concat(ip ? ['pimport:ip:' + ip] : []);
  const mins = await loginLocked(env, keys);
  if (mins) throw new HttpError(429, `محاولات كثيرة — أعد المحاولة بعد ${mins} دقيقة`);
  const given = await sha256Hex(String((request && request.headers.get('X-Import-Key')) || ''));
  if (!timingSafeEqual(given, await sha256Hex(secret))) { await loginFailed(env, keys); throw new HttpError(403, 'مفتاح الاستيراد غير صحيح'); }
  return keys;
}
async function reportDataByKey(env) {
  const all = async (sql) => (await env.DB.prepare(sql).all()).results || [];
  return {
    ok: true, ownerId: ownerIdOf(env),
    users: await all('SELECT id, username, name, role, active, created_at, parent_id, rate, parent_rate FROM users'),
    orders: await all('SELECT id, number, status, customer_name, created_by, created_at, updated_at, data FROM orders'),
    items: await all('SELECT * FROM items'),
    settings: await all('SELECT * FROM settings'),
  };
}
async function purchasesImportByKey(env, body, request) {
  const keys = await checkImportKey(env, request);
  const ownerId = ownerIdOf(env);
  const owner = await env.DB.prepare('SELECT id, name FROM users WHERE id = ?').bind(ownerId).first();
  if (!owner) throw new HttpError(400, 'حساب المالك غير موجود');
  const list = body && Array.isArray(body.purchases) ? body.purchases : null;
  if (!list || !list.length || list.length > 300) throw new HttpError(400, 'لا توجد فواتير صالحة للاستيراد');
  list.forEach(cleanPurchase); // تحقق مبكر قبل لمس الأصناف
  const items = ((await env.DB.prepare('SELECT id, data FROM items').all()).results || []).map((r) => safeParse(r.data, null)).filter(Boolean);
  const changed = new Map();
  let created = 0, updated = 0;
  const COLORS = { fabric: '#a0826d', foam: '#e8e2d0', wood: '#8b5a2b', acc: '#7f8c8d' };
  const num2 = (v) => Math.round(Number(v) * 100) / 100;
  const sorted = list.slice().sort((a, b) => String(a.invoice_date || '').localeCompare(String(b.invoice_date || '')));
  for (const p of sorted) {
    for (const l of (p.lines || [])) {
      if (!l || !['fabric', 'foam', 'wood', 'acc'].includes(l.category)) continue;
      const key = `${String(p.supplier).trim()}|${String(l.code || l.name).trim()}`;
      let it = items.find((i) => Array.isArray(i.purchaseCodes) && i.purchaseCodes.includes(key)) || (l.itemId ? items.find((i) => i.id === l.itemId) : null);
      if (!it) {
        it = { id: uid(), name: String(l.itemName || l.name).slice(0, 80), category: l.category, unit: l.category === 'acc' ? 'pc' : 'm', price: 0,
          depth: 0.8, w: 0.5, h: 0.5, shape: 'rect', color: COLORS[l.category], active: false };
        items.push(it); created++; changed.set(it.id, it);
      }
      if (!Array.isArray(it.purchaseCodes)) it.purchaseCodes = [];
      if (!it.purchaseCodes.includes(key)) { it.purchaseCodes = it.purchaseCodes.concat(key).slice(-50); changed.set(it.id, it); }
      const d = String(p.invoice_date || '').slice(0, 10) || now().slice(0, 10);
      const u = Number(l.unitNet);
      if (Number.isFinite(u) && u > 0 && (!it.costDate || d >= it.costDate)) {
        it.cost = num2(u); it.costDate = d; it.supplier = String(p.supplier).trim().slice(0, 120);
        if (l.sheetLen && it.category === 'foam') it.sheetLen = num2(l.sheetLen);
        updated++; changed.set(it.id, it);
      }
      l.itemId = it.id;
    }
  }
  const ts = now();
  const st = [...changed.values()].map((i) => env.DB.prepare('INSERT INTO items (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at').bind(i.id, JSON.stringify(i), ts));
  for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  const r = await importPurchases(env, { id: owner.id }, { purchases: list });
  await env.DB.batch(keys.map((k) => env.DB.prepare('DELETE FROM login_fail WHERE k = ?').bind(k)));
  return { ok: true, added: r.added, skipped: r.skipped, itemsCreated: created, itemsUpdated: updated, itemsChanged: changed.size };
}

/* اقتراحات ربط فواتير الموردين بالتكاليف المسجّلة يدوياً في الطلبات (البنود الإضافية). قراءة فقط.
   - «مطابقة المبلغ»: بند تكلفة يساوي صافي الفاتورة أو إجماليها (فرق ≤ 1 ريال أو 0.5٪) خلال 60 يوماً،
     أو يساوي أحد بنودها بشرط أن يدل اسم التكلفة على النوع نفسه أو المورد نفسه (الأرقام المدوّرة وحدها مصادفة).
   - «اسم المورد أو الصنف»: اسم التكلفة يذكر المورد (القثمي، النساج…) أو اسم صنف من الفاتورة، خلال 20 يوماً.
   - «نوع وتاريخ متقاربان»: النوع نفسه (قماش، إسفنج…) خلال 10 أيام ومبلغ قريب (±30٪ من الفاتورة أو أحد بنودها).
   يُستبعد ما يتعارض: اسم التكلفة يذكر نوعاً آخر أو مورداً آخر. التاريخ المرجعي: آخر تعديل للتكاليف أو تاريخ الطلب. */
const PUR_KINDS = [
  ['قماش', /قماش|شنيل|قطيف|جوت|بوكليه|مخمل|كتان|جاكار|جاكر|خيش/],
  ['إسفنج', /[اإ]?سفنج|فوم/],
  ['بوليستر', /بوليستر|بلستر|بليستر/],
  ['موكيت وسجاد', /موكيت|مكيت|سجاد|لباد|فنيل|فرام/],
  ['خشب', /خشب|بديل/],
  ['تصنيع مجلس', /مصنع|تصنيع/],
  ['إكسسوار', /حبل|سلسل|اكسسوار|إكسسوار|شراشيب|كلف/],
];
const normAr = (t) => String(t || '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ً-ْ]/g, '');
const kindsOf = (txt) => PUR_KINDS.filter(([, re]) => re.test(normAr(txt))).map(([k]) => k);
const SUP_STOP = new Set(['شركه', 'شركة', 'مؤسسه', 'مصنع', 'محلات', 'للتجاره', 'التجاريه', 'للتجارة', 'التجارية', 'المطوره', 'للاسفنج', 'للاثاث', 'للاقمشه', 'التجهيز', 'البدائل', 'الارضيات', 'المدينه', 'علي', 'محمد', 'travera']);
const supTokens = (name) => normAr(name).replace(/[()]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !SUP_STOP.has(w));
async function purchaseMatches(env) {
  await ensurePurchases(env);
  const purs = ((await env.DB.prepare('SELECT * FROM purchases').all()).results || []).map((x) => ({ id: x.id, supplier: x.supplier, invoice_no: x.invoice_no || '', invoice_date: x.invoice_date || '', ...(safeParse(x.data, {}) || {}) }));
  const orders = ((await env.DB.prepare('SELECT id, number, status, data FROM orders').all()).results || []).map((r) => ({ r, d: safeParse(r.data, null) })).filter((x) => x.d && x.r.status !== 'cancelled');
  const day = (v) => { const t = Date.parse(String(v || '').slice(0, 10)); return Number.isFinite(t) ? t : null; };
  const n2 = (v) => Math.round(Number(v) * 100) / 100;
  const close = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b > 0 && Math.abs(a - b) <= Math.max(1, b * 0.005);
  const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b > 0 && Math.abs(a - b) <= b * 0.3;
  const allSupTokens = new Set(purs.flatMap((p) => supTokens(p.supplier)));
  const P = purs.map((p) => {
    const lines = Array.isArray(p.lines) ? p.lines : [];
    const net = p.totals && Number.isFinite(Number(p.totals.net)) ? n2(p.totals.net) : n2(lines.reduce((t, l) => t + (Number(l.net) || 0), 0));
    const total = p.totals && Number.isFinite(Number(p.totals.total)) ? n2(p.totals.total) : n2(lines.reduce((t, l) => t + (Number(l.total) || 0), 0));
    const whole = [['net', 'صافي الفاتورة قبل الضريبة', net], ['total', 'إجمالي الفاتورة شامل الضريبة', total]];
    const parts = lines.length > 1 ? lines.flatMap((l) => [['بند «' + String(l.name || '').slice(0, 40) + '» قبل الضريبة', n2(l.net), l], ['بند «' + String(l.name || '').slice(0, 40) + '» شامل الضريبة', n2(l.total), l]]) : [];
    const kinds = [...new Set(lines.flatMap((l) => kindsOf(l.name + ' ' + (l.category === 'fabric' ? 'قماش' : l.category === 'foam' ? 'اسفنج' : ''))))];
    // كلمات أسماء الأصناف المميزة (مثل «أبو طير»): كلمتان متتاليتان من اسم البند
    const prod = [...new Set(lines.flatMap((l) => { const w = normAr(l.name).split(/[\s\-–]+/).filter((x) => x.length >= 2 && !/^[\d×x*]+$/.test(x)); return w.slice(0, -1).map((x, i) => x + ' ' + w[i + 1]); }))].filter((b) => !kindsOf(b).length || b.split(' ').length > 1);
    return { p, t: day(p.invoice_date), net, total, whole, parts, kinds, sup: supTokens(p.supplier), prod };
  });
  const out = [];
  for (const { r, d } of orders) {
    const extras = Array.isArray(d.extraCosts) ? d.extraCosts : [];
    const refs = [day(d.costUpdatedAt), day(d.createdAt)].filter((x) => x !== null);
    extras.forEach((e, ei) => {
      const amt = n2(e && e.amount), name = String((e && e.name) || '').trim(), nn = normAr(name);
      if (!(amt > 0)) return;
      const ek = kindsOf(name);
      const namedSups = [...allSupTokens].filter((t) => nn.includes(t));
      const cands = [];
      for (const x of P) {
        const days = x.t === null || !refs.length ? null : Math.round(Math.min(...refs.map((t) => Math.abs(t - x.t))) / 864e5);
        const kindOk = ek.length && x.kinds.some((k) => ek.includes(k));
        const kindConflict = ek.length && x.kinds.length && !kindOk;
        const supHit = x.sup.some((t) => nn.includes(t));
        const supConflict = namedSups.length && !supHit;
        if (kindConflict || supConflict) continue;
        const prodHit = x.prod.some((b) => b.length >= 6 && nn.includes(b));
        const hitW = x.whole.find(([, , a]) => close(amt, a));
        const hitL = !hitW && (kindOk || supHit || prodHit) ? x.parts.find(([, a]) => close(amt, a)) : null;
        const lim = (n) => days === null || days <= n;
        if ((hitW || hitL) && lim(60)) { cands.push({ x, days, strength: 'amount', basis: hitW ? hitW[1] : hitL[0], score: 1000 + (supHit || prodHit ? 200 : 0) - (days || 0) }); continue; }
        if ((supHit || prodHit) && days !== null && days <= 20) { cands.push({ x, days, strength: 'name', basis: supHit ? 'اسم المورد في بند التكلفة' : 'اسم الصنف في بند التكلفة', score: 500 - days }); continue; }
        const amtNear = near(amt, x.net) || near(amt, x.total) || x.parts.some(([, a]) => near(amt, a));
        if (kindOk && amtNear && days !== null && days <= 10) cands.push({ x, days, strength: 'kind', basis: 'النوع: ' + ek.filter((k) => x.kinds.includes(k)).join('، ') + ' ومبلغ قريب', score: 100 - days });
      }
      cands.sort((a, b) => b.score - a.score);
      const best = cands.filter((c) => c.strength === cands[0]?.strength);
      best.slice(0, 2).forEach((c) => out.push({
        strength: c.strength, basis: c.basis, days: c.days,
        order: { id: r.id, number: r.number, customer: (d.customer && d.customer.name) || '', date: String(d.createdAt || '').slice(0, 10), costDate: String(d.costUpdatedAt || '').slice(0, 10) },
        cost: { index: ei, name, amount: amt },
        purchase: { id: c.x.p.id, supplier: c.x.p.supplier, invoice_no: c.x.p.invoice_no, invoice_date: c.x.p.invoice_date, net: c.x.net, total: c.x.total, order_id: c.x.p.order_id || '' },
      }));
    });
  }
  const rank = { amount: 0, name: 1, kind: 2 };
  out.sort((a, b) => rank[a.strength] - rank[b.strength] || (a.days ?? 99) - (b.days ?? 99));
  return { ok: true, matches: out.slice(0, 300), counts: { purchases: purs.length, orders: orders.length } };
}

/* ------------------------------ خدمة ملفات الواجهة ------------------------------ */
function serveAsset(pathname) {
  const key = pathname === '/' ? '/index.html' : pathname.replace(/\/+$/, '');
  /* مطابقة دقيقة فقط — بلا رجوع إلى index.html لأي مسار مجهول.
     كان السطر القديم: (key.includes('.') ? null : ASSETS['/index.html'])
     فيخدم واجهة الموظفين على أي مسار بلا نقطة (/foo، /anything …)، وهو تسريب
     لواجهة داخلية على رابط عشوائي. لا حاجة للرجوع: التطبيق بلا توجيه بالمسار
     ولا بالـ hash، وكل المسارات المشروعة إما أصول بالاسم أو تُعالَج قبل هذه الدالة
     (/ و /customer-design و /api/*؛ والرابط الملغى /customer-design-expanded يُحوَّل). */
  const a = ASSETS[key] || ASSETS[key + '/index.html'];
  if (!a) return new Response('404', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  let body = a.body;
  if (a.b64) body = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': a.ct,
      'Cache-Control': (key === '/index.html' || key === '/sw.js' || key.endsWith('.js')) ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/* ------------------------------ أدوات ------------------------------ */
const now = () => new Date().toISOString();
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
function randomToken() { const a = crypto.getRandomValues(new Uint8Array(32)); return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join(''); }
function b64(bytes) { let s = ''; bytes.forEach((b) => (s += String.fromCharCode(b))); return btoa(s); }
function unb64(str) { const s = atob(str); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
function safeParse(text, fallback = null) { try { return JSON.parse(text); } catch (_) { return fallback; } }
function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers) });
}
/* سياسة CORS صارمة: لا يُقبل إلا النطاقات المذكورة في ALLOWED_ORIGIN (بدونها لا شيء).
    '*' لا يُقبل؛ النطاقات تُفصل بفواصل وكل نطاق مستقل — وتُعاد فقط الترويسة المطابقة للأمان.
    (Authorization? x-session-token) مع نطاق مذكور فقط — فلا تتسرب الجلسة لنطاق غير مصرّح. */
function parseAllowedOrigins(env) {
  const raw = env && env.ALLOWED_ORIGIN ? String(env.ALLOWED_ORIGIN) : '';
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts.includes('*')) return null;
  return new Set(parts);
}
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = parseAllowedOrigins(env);
  const headers = {
    // PUT مطلوب: الواجهة تعدّل التصاميم والمصروفات بـ PUT، وتطبيق أندرويد (المصدر https://localhost) يمرّ بفحص مسبق
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-session-token',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  // fail-closed: لا تُعاد أي ترويسة سماح إلا لمطابقة النطاق المسموح
  if (origin && allowed && allowed.has(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}
