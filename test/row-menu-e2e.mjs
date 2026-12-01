/* اختبار واجهة آلي لقائمة «إجراءات» في جدول الطلبات على شاشة الحاسب: القائمة المفتوحة فوق خلايا الصفوف التالية
   (عمود الإجراءات ثابت sticky فكانت خلايا الصفوف التالية تُرسم فوقها وتقطع نصوصها). الاستخدام: node test/row-menu-e2e.mjs */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { routeDownloads, TEST_DL } from './_downloads.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(path.join(root, 'worker', 'worker.js'), 'utf8')).toString('base64'));
const { envWith } = await import(pathToFileURL(path.join(here, '_d1-mem.mjs')).href);

let pass = 0, fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 500) : '')); }
};
const PW = 'test1234';
const salt = crypto.randomBytes(16);
const H = `pbkdf2$100000$${salt.toString('base64')}$${crypto.pbkdf2Sync(PW, salt, 100000, 32, 'sha256').toString('base64')}`;
const past = new Date(Date.now() - 86400000 * 400).toISOString();
const at = new Date(Date.now() - 86400000 * 3).toISOString();
const U = (id, username, name, role, extra = {}) => ({ id, username, name, role, active: 1, created_at: past, must_change_password: 0, password_hash: H, ...extra });
// ربح كل طلب = 1000 (بيع 2000 قبل الضريبة − تكلفة 1000)
const ord = (id, number, by, byName, rates, extra = {}) => {
  const d = Object.assign({ id, number, status: 'delivered', createdBy: by, createdByName: byName, createdAt: at, updatedAt: at,
    customer: { name: 'عميل ' + number, phone: '05000' + number }, design: { pieces: [] },
    subtotal: 2000, discount: 0, vat: { enabled: false, rate: 15 }, vatRate: 0, total: 2000, paid: 2000, remaining: 0, costTotal: 1000,
    commRates: rates, payments: [{ id: 'p' + id, at: at.slice(0, 10), amount: 2000, method: 'cash', by: byName }] }, extra);
  return { id, number, status: d.status, customer_name: d.customer.name, created_by: by, created_at: at, updated_at: at, data: JSON.stringify(d) };
};
const now = new Date().toISOString();
const orders = Array.from({ length: 10 }, (_, i) => {
  const id = 'o' + i, number = 1001 + i;
  const od = { id, number, status: i === 8 ? 'quote' : i === 9 ? 'cancelled' : i % 2 ? 'delivered' : 'in_progress', createdBy: '1', createdByName: 'المالك', createdAt: now, updatedAt: now,
    customer: { name: 'عميل ' + (i + 1), phone: '05000000' + (10 + i) }, design: { walls: [], pieces: [] }, lines: [],
    manualRows: [{ name: 'مجلس', qty: 1, unit: 'خدمة', price: 1000 + i }], subtotal: 1000 + i, discount: 0, vat: { enabled: false, rate: 15 }, vatRate: 0, total: 1000 + i, paid: 0, remaining: 1000 + i, payments: [] };
  return { id, number, status: od.status, customer_name: od.customer.name, created_by: '1', created_at: now, updated_at: now, data: JSON.stringify(od) };
});
const env = envWith({
  users: [U('1', 'owner', 'المالك', 'admin', { rate: 10 })],
  sessions: [], orders, counters: [{ key: 'order_no', value: 1010 }], items: [],
  settings: [{ id: 1, data: JSON.stringify({ sellerRate: 10, vatEnabled: false, commBase: 'total' }), updated_at: past }],
});
for (const t of ['customer_designs', 'permission_audit', 'activity', 'expenses', 'user_permissions']) env.DB.tables.set(t, []);
env.ADMIN_INIT_PASSWORD = '';
env.OWNER_USER_ID = '1';
{
  const prep = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    let s = String(sql).replace(/lower\(username\)\s*=\s*\?/i, 'username = ?').replace(/\bid IS NOT \?/i, 'id <> ?');
    // D1 الوهمية لا تفهم القيمة الحرفية «1» داخل VALUES: صيغة مكافئة بمعامل
    if (/INSERT INTO settings \(id, data, updated_at\) VALUES \(1, \?, \?\)/.test(s)) {
      s = s.replace('VALUES (1, ?, ?)', 'VALUES (?, ?, ?)');
      const st = prep(s);
      return { ...st, bind: (...a) => st.bind(1, ...a) };
    }
    return prep(s);
  };
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
let origin = '';
const server = http.createServer((req, res) => {
  const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/')) {
      try {
        const r = await worker.fetch(new Request(origin + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'host')), body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks).toString('utf8') }), env);
        res.statusCode = r.status; r.headers.forEach((v, k) => res.setHeader(k, v)); res.end(Buffer.from(await r.arrayBuffer()));
      } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: String(e && e.message) })); }
      return;
    }
    if (u.pathname === '/config.js') { res.writeHead(200, { 'content-type': MIME['.js'] }); res.end(`window.APP_CONFIG = { apiUrl: ${JSON.stringify(origin)} };`); return; }
    if (u.pathname === '/sw.js') { res.writeHead(404); res.end(); return; }
    let p = decodeURIComponent(u.pathname); if (p.endsWith('/')) p += 'index.html';
    const f = path.join(root, p);
    if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(fs.readFileSync(f));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
origin = 'http://127.0.0.1:' + server.address().port;

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
if (!CHROME) { console.log('لا يوجد Chrome/Edge — تخطّي اختبار الواجهة'); server.close(); process.exit(2); }
const puppeteer = (await import('puppeteer-core')).default;
const browser = await puppeteer.launch({ downloadBehavior: TEST_DL, executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-gpu', '--mute-audio'] });
routeDownloads(browser); // تنزيلات الاختبار إلى Documents/majlis-test-downloads لا مجلد التنزيلات
const pageErrors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(username, opts = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  /* الأرقام القديمة في هذا الاختبار تشمل الطلب «الجديد»: نختار كل الحالات في «يشمل التقرير»
     إلا حين نختبر الافتراضي نفسه (opts.defaultInclude) */
  if (!opts.defaultInclude) await page.evaluateOnNewDocument(() => { try { if (!sessionStorage.getItem('incSet')) { localStorage.setItem('majlis_rep_inc', JSON.stringify({ statuses: ['new', 'progress', 'done', 'delivered'], paidOnly: false })); sessionStorage.setItem('incSet', '1'); } } catch (_) { /* */ } });
  page.on('pageerror', (e) => pageErrors.push(username + ': ' + String(e.message).split('\n')[0]));
  // التقاط التنزيلات: browserDownload ينقر رابط blob بسمة download
  /* فحص تخطيط كل صفحة PDF لحظة تصويرها: لا صف ولا نص يتجاوز منطقة المحتوى إلى التذييل أو يُقصّ */
  await page.evaluateOnNewDocument(() => {
    window.__pdfPages = [];
    let real;
    Object.defineProperty(window, 'html2canvas', {
      configurable: true,
      get() { return real && (async (el, o) => {
        if (el.classList && el.classList.contains('rep-page')) {
          const body = el.querySelector('.rp-body').getBoundingClientRect(), foot = el.querySelector('.rp-foot').getBoundingClientRect(), pg = el.getBoundingClientRect();
          const items = [...el.querySelectorAll('.rp-body tr, .rp-body h2, .rp-body .rp-kpis, .rp-body .rp-notes')];
          const over = items.filter((x) => x.getBoundingClientRect().bottom > body.bottom + 0.5).map((x) => x.textContent.replace(/\s+/g, ' ').trim().slice(0, 60));
          window.__pdfPages.push({ title: (el.querySelector('.rp-head h1, .rp-head b') || {}).textContent, over, footIn: foot.bottom <= pg.bottom + 0.5 && foot.top >= body.bottom - 0.5, foot: el.querySelector('.rp-foot').textContent.trim() });
        }
        return real(el, o);
      }); },
      set(v) { real = v; },
    });
  });
  await page.evaluateOnNewDocument(() => {
    window.__dl = [];
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download) return orig.call(this);
      const name = this.download, href = this.href;
      window.__dl.push(fetch(href).then((r) => r.arrayBuffer()).then((b) => {
        const u8 = new Uint8Array(b);
        let bin = ''; for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        return { name, size: b.byteLength, b64: btoa(bin) };
      }));
    };
  });
  await page.setViewport({ width: 1366, height: 900 });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#loginUser', { visible: true });
  await page.type('#loginUser', username); await page.type('#loginPass', PW);
  await page.click('#loginForm button[type=submit]');
  await page.waitForFunction(() => !document.getElementById('app').hidden, { timeout: 30000 });
  await sleep(3000);
  await page.evaluate(() => { const m = document.getElementById('modal'); if (m && !m.hidden) document.getElementById('modalClose').click(); });
  return page;
}
try {
  const page = await login('owner');
  await page.setViewport({ width: 1366, height: 768 }); await sleep(500);
  await page.evaluate(() => document.querySelector('#mainNav [data-page="orders"]').click()); await sleep(1200);
  for (let k = 0; k < 3 && await page.evaluate(() => !!document.querySelector('.hj-dim')); k++) { await page.keyboard.press('Escape'); await sleep(300); }
  // قائمة صف علوي تمتد فوق صفوف تحته: كل نقطة داخلها يجب أن تكون من القائمة نفسها
  await page.evaluate(() => { const b = document.querySelectorAll('#ordersTable .rmenu-btn')[1]; b.scrollIntoView({ block: 'start' }); window.scrollBy(0, -120); }); await sleep(300);
  await page.evaluate(() => document.querySelectorAll('#ordersTable .rmenu-btn')[1].click()); await sleep(400);
  const res = await page.evaluate(() => {
    const l = document.querySelector('.rmenu-list:not([hidden])');
    const r = l.getBoundingClientRect(); const bad = [];
    for (let x = r.left + 6; x < r.right - 4; x += 20) for (let y = r.top + 6; y < r.bottom - 4; y += 14) {
      const h = document.elementFromPoint(x, y); if (!h || !l.contains(h)) bad.push([Math.round(x), Math.round(y), h && (h.dataset.open ? 'open-btn' : h.className || h.tagName)]);
    }
    return { n: bad.length, sample: bad.slice(0, 5), rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], vw: innerWidth };
  });
  ok(res.n === 0 && res.rect[0] >= 0 && res.rect[0] + res.rect[2] <= res.vw, 'قائمة الإجراءات فوق كل الصفوف: لا يغطيها زر «فتح» ولا تُقص', res);
  await page.keyboard.press('Escape'); await sleep(200);
  ok(!(await page.evaluate(() => document.querySelector('.rmenu-host-open'))), 'إغلاق القائمة يعيد الخلية لطبقتها');
  // عرض سعر وطلب ملغى: لا عمولة «لم تُصرف»، والملغى بلا متبقٍ مستحق، ولا شارة «عرض سعر» مكررة
  const rows = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#ordersTable tbody tr')].map((tr) => [tr.querySelector('.c-no b').textContent.trim(), {
    comm: (tr.querySelector('.c-comm') || {}).innerText || '', rem: tr.querySelector('.c-rem').innerText.trim(), noBadge: !tr.querySelector('.c-no .badge.st-quote') }])));
  ok(!/لم تُصرف/.test(rows['#1009'].comm) && !/لم تُصرف/.test(rows['#1010'].comm) && /لم تُصرف/.test(rows['#1001'].comm), 'العمولة للمبيعات فقط: لا «لم تُصرف» لعرض السعر ولا للملغى', rows);
  ok(rows['#1010'].rem === '—' && rows['#1009'].noBadge, 'الملغى بلا متبقٍ مستحق (—)، وعرض السعر بلا شارة مكررة', { c: rows['#1010'], q: rows['#1009'] });
  await page.browserContext().close();
  // متصفح بالعربية: خانة التاريخ باتجاهها الطبيعي (كانت أسماء «يوم/شهر/سنة» تنقلب)
  const ctx2 = await browser.createBrowserContext();
  const p2 = await ctx2.newPage();
  await p2.evaluateOnNewDocument(() => { Object.defineProperty(navigator, 'language', { get: () => 'ar-SA' }); Object.defineProperty(navigator, 'languages', { get: () => ['ar-SA', 'ar'] }); });
  await p2.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' }); await sleep(1500);
  // Chrome يفرض اتجاه خانة التاريخ من لغة المتصفح نفسه (المتصفح هنا إنجليزي)، فنتحقق أن القاعدة تنطبق على الخانة
  const dir = await p2.evaluate(() => ({ cls: document.documentElement.classList.contains('rtl-locale'), rule: document.getElementById('ordFrom').matches('.rtl-locale input[type="date"]'),
    css: [...document.styleSheets].some((sh) => { try { return [...sh.cssRules].some((r) => r.selectorText && r.selectorText.includes('.rtl-locale input[type="date"]') && r.style.direction === 'rtl'); } catch (_) { return false; } }) }));
  ok(dir.cls && dir.rule && dir.css, 'متصفح عربي: خانات التاريخ من اليمين (لا تنقلب أسماء الحقول)', dir);
  await ctx2.close();
} catch (e) {
  fail++; console.log('FAIL  استثناء: ' + (e && e.stack || e));
} finally {
  ok(!pageErrors.length, 'لا أخطاء JavaScript في الصفحة', pageErrors);
  await browser.close(); server.close();
  console.log(`\n=== row-menu: PASS=${pass} FAIL=${fail} ===`);
  process.exit(fail ? 1 : 0);
}
