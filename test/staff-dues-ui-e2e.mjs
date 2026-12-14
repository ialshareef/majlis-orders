/* مستحقات الموظفين — اختبار واجهة على الخادم الحقيقي وSQLite مؤقتة: تسجيل مستحقين لمندوب من الشاشة، تحديد وصرف،
   ظهور المصروف في القائمة، إلغاء الصرف، والمندوب يرى مستحقاته للاطلاع فقط، والجوال بلا تمرير أفقي.
   الاستخدام: node test/staff-dues-ui-e2e.mjs */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { SqliteD1 } from './_d1-sqlite.mjs';
import { routeDownloads, TEST_DL } from './_downloads.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const workerMod = await import('data:text/javascript;base64,' + Buffer.from(read('worker/worker.js')).toString('base64'));
const worker = workerMod.default;

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log('PASS  ' + name); } else { fail++; console.log('FAIL  ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 500) : '')); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// لقطات اختيارية للمراجعة البصرية: WA_SHOTS=<مجلد>
const SHOTS = process.env.WA_SHOTS || '';
const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); } };

/* ---------------- بيئة: SQLite حقيقية + مستخدمون وطلب ---------------- */
const PW = 'test1234';
const H = (() => { const salt = crypto.randomBytes(16); const h = crypto.pbkdf2Sync(PW, salt, 100000, 32, 'sha256'); return `pbkdf2$100000$${salt.toString('base64')}$${h.toString('base64')}`; })();
const DB = new SqliteD1();
DB.exec(read('worker/schema.sql'));
DB.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0');
const T0 = new Date(Date.now() - 86400000).toISOString();
for (const [id, un, n, r] of [['1', 'owner', 'المالك', 'admin'], ['2', 'husain', 'حسين', 'mandoub'], ['3', 'staff1', 'موظف', 'staff']]) {
  DB.db.prepare('INSERT INTO users (id, username, name, password_hash, role, active, created_at, must_change_password) VALUES (?,?,?,?,?,1,?,0)').run(id, un, n, H, r, T0);
}
const od = { id: 'o1', number: 1150, status: 'new', createdBy: '1', createdByName: 'المالك', createdAt: T0, updatedAt: T0, customer: { name: 'عميل المشوار', phone: '0500000001' },
  design: { walls: [], pieces: [] }, lines: [], manualRows: [{ name: 'مجلس', qty: 1, unit: 'خدمة', price: 2000 }], subtotal: 2000, discount: 0, vat: { enabled: false, rate: 15 }, vatRate: 0, total: 2000, paid: 0, remaining: 2000, payments: [] };
DB.db.prepare('INSERT INTO orders (id, number, status, customer_name, created_by, created_at, updated_at, data) VALUES (?,?,?,?,?,?,?,?)').run('o1', 1150, 'new', od.customer.name, '1', T0, T0, JSON.stringify(od));
DB.db.prepare("UPDATE counters SET value = 1150 WHERE key = 'order_no'").run();
const env = { DB, OWNER_USER_ID: '1', ALLOWED_ORIGIN: 'http://127.0.0.1' };

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
let origin = '';
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/')) {
      const request = new Request(origin + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'host')),
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks).toString('utf8') });
      try { const r = await worker.fetch(request, env); res.statusCode = r.status; r.headers.forEach((v, k) => res.setHeader(k, v)); res.end(Buffer.from(await r.arrayBuffer())); }
      catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: String(e && e.message) })); }
      return;
    }
    if (u.pathname === '/config.js') { res.writeHead(200, { 'content-type': MIME['.js'] }); res.end(`window.APP_CONFIG = { apiUrl: ${JSON.stringify(origin)} };`); return; }
    if (u.pathname === '/sw.js') { res.writeHead(404); res.end(); return; }
    let p = decodeURIComponent(u.pathname); if (p.endsWith('/')) p += 'index.html';
    const file = path.join(root, p);
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(file));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
origin = 'http://127.0.0.1:' + server.address().port;
env.ALLOWED_ORIGIN = origin;

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
if (!CHROME) { console.log('لا يوجد Chrome/Edge — تخطّي اختبار الواجهة'); server.close(); process.exit(fail ? 1 : 2); }
const puppeteer = (await import('puppeteer-core')).default;
const browser = await puppeteer.launch({ downloadBehavior: TEST_DL, executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-gpu', '--mute-audio'] });
routeDownloads(browser);
const pageErrors = [];

async function loginPage(username, vp = { width: 1280, height: 900 }) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(username + ': ' + String(e.message).split('\n')[0]));
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  await page.setViewport(vp);
  await page.evaluateOnNewDocument(() => {
    // اعتراض فتح واتساب: يُسجَّل الرابط ولا يُفتح شيء. __block=true يحاكي مانع النوافذ المنبثقة
    window.__opened = []; window.__block = false;
    window.open = (u, t) => { window.__opened.push(String(u)); return window.__block ? null : { opener: window, closed: false }; };
    try { localStorage.setItem('majlis_tour_seen', '1'); } catch (_) { /* */ }
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#loginUser', { visible: true });
  await page.type('#loginUser', username);
  await page.type('#loginPass', PW);
  await page.click('#loginForm button[type=submit]');
  await page.waitForFunction(() => { const a = document.getElementById('app'); return a && !a.hidden; }, { timeout: 30000 });
  await sleep(3200);
  await page.evaluate(() => { const m = document.getElementById('modal'); if (m && !m.hidden) document.getElementById('modalClose').click(); document.querySelectorAll('.tour, .spot-tour, [class*="tour-"]').forEach((el) => el.remove()); });
  return { page, ctx };
}
const click = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); if (!el) throw new Error('missing ' + s); el.click(); }, sel);
const txt = (page, sel) => page.evaluate((s) => (document.querySelector(s) || {}).textContent || '', sel);
const vis = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return !!el && !el.hidden && el.getClientRects().length > 0; }, sel);
const setVal = (page, sel, v) => page.evaluate((s, val) => { const el = document.querySelector(s); el.value = val; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }, sel, v);
const modalOpen = (page) => page.evaluate(() => !document.getElementById('modal').hidden);
const waitModalClosed = (page) => page.waitForFunction(() => document.getElementById('modal').hidden, { timeout: 10000 });
const goDues = async (page) => { await page.evaluate(() => document.querySelector('#mainNav [data-page="dues"]').click()); await page.waitForFunction(() => document.getElementById('page-dues').classList.contains('active') && !/جارٍ تحميل/.test(document.getElementById('duesBox').textContent), { timeout: 15000 }); await sleep(400); };
const goExp = async (page) => { await page.evaluate(() => document.querySelector('#mainNav [data-page="expenses"]').click()); await sleep(1500); };
const addDue = async (page, note, amount, withOrder) => {
  await click(page, '#dueAdd'); await page.waitForSelector('#duNote', { visible: true });
  await page.evaluate((n, a, o) => { const s = document.getElementById('duUser'); s.value = '2'; document.getElementById('duNote').value = n; document.getElementById('duAmount').value = a; if (o) document.getElementById('duOrder').value = 'o1'; }, note, amount, withOrder);
  await click(page, '#duSave'); await waitModalClosed(page); await sleep(500);
};
try {
  const { page: P } = await loginPage('owner');
  ok(await vis(P, '#mainNav [data-page="dues"]'), 'القائمة: قسم «مستحقات الموظفين» مستقل تحت «المصروفات والعهدة»');
  await goDues(P);
  await addDue(P, 'مشوار توصيل للعميل', '50', true);
  await addDue(P, 'مشوار شراء قماش', '30', false);
  const db1 = DB.db.prepare("SELECT * FROM staff_dues ORDER BY amount DESC").all();
  ok(db1.length === 2 && db1[0].user_id === '2' && db1[0].order_id === 'o1' && db1[1].order_id === null && db1.every((d) => d.status === 'due'), 'التسجيل من الشاشة: مستحقان لحسين (أحدهما مرتبط بالطلب #1150) غير مصروفين', db1.map((d) => [d.note, d.amount, d.order_id]));
  const t1 = (await txt(P, '#page-dues')).replace(/\s+/g, ' ');
  ok(/حسين/.test(t1) && /له غير مصروف 80\.00/.test(t1) && /الطلب #1150/.test(t1) && DB.db.prepare('SELECT COUNT(*) n FROM expenses').get().n === 0, 'البطاقة: «له غير مصروف 80.00» والطلب ظاهر، ولا مصروف بعد', t1.slice(0, 300));
  ok(await vis(P, '[data-duewa="2"]') && await vis(P, '[data-duepdf="2"]'), 'كشف PDF بجانبه «مشاركة الكشف واتساب»');
  // التحديد يغيّر المجموع
  await P.evaluate(() => { const c = [...document.querySelectorAll('.due-chk')].find((x) => x.dataset.amt === '30'); c.checked = false; c.dispatchEvent(new Event('change')); });
  const s1 = await txt(P, '[data-duesum="2"]');
  await P.evaluate(() => { const c = [...document.querySelectorAll('.due-chk')].find((x) => x.dataset.amt === '30'); c.checked = true; c.dispatchEvent(new Event('change')); });
  ok(s1 === '50.00' && (await txt(P, '[data-duesum="2"]')) === '80.00', 'مجموع «صرف المحدد» يتحدث مع التحديد (50 ثم 80)', s1);
  // تكلفة الطلب: المستحق المرتبط (50) في ملخص الطلب فوراً قبل الصرف
  await P.evaluate(() => document.querySelector('#mainNav [data-page="orders"]').click()); await sleep(1200);
  await P.evaluate(() => document.querySelector('[data-sum="o1"]').click()); await sleep(1500);
  const sm = (await txt(P, '#modal')).replace(/\s+/g, ' ');
  ok(/أتعاب ومشاوير الموظفين/.test(sm) && /أتعاب حسين — مشوار توصيل للعميل/.test(sm) && /غير مصروف/.test(sm) && /-50\.00/.test(sm), 'ملخص الطلب #1150: «أتعاب ومشاوير الموظفين» (50) ضمن التكاليف قبل الصرف', sm.slice(0, 400));
  await P.evaluate(() => document.getElementById('modalClose').click()); await sleep(300);
  await goDues(P);
  // صرف مستحق واحد فقط (30) بزره
  await P.evaluate(() => { const r = [...document.querySelectorAll('.due-row')].find((x) => /شراء قماش/.test(x.textContent)); r.querySelector('[data-duepay1]').click(); });
  await P.waitForSelector('#dpOk', { visible: true });
  ok(/30\.00/.test(await txt(P, '#modalBody')) && !/مشوار توصيل/.test(await txt(P, '#modalBody')), 'زر «صرف» بجانب المستحق يصرفه وحده (30)');
  await click(P, '#dpOk'); await waitModalClosed(P); await sleep(1500);
  ok(DB.db.prepare("SELECT COUNT(*) n FROM staff_dues WHERE status = 'paid'").get().n === 1 && DB.db.prepare('SELECT COUNT(*) n FROM expenses').get().n === 1, 'صُرف مستحق واحد فقط وبقي الآخر غير مصروف');
  // ثم صرف الباقي
  await click(P, '[data-duepay="2"]'); await P.waitForSelector('#dpOk', { visible: true });
  ok(/50\.00/.test(await txt(P, '#modalBody')), 'نافذة الصرف تعرض المتبقي 50.00');
  await click(P, '#dpOk'); await waitModalClosed(P); await sleep(1500);
  const ex = DB.db.prepare('SELECT * FROM expenses ORDER BY amount DESC').all();
  ok(ex.length === 2 && ex[0].amount === 50 && ex[0].order_id === 'o1' && ex[1].amount === 30 && ex.every((e) => e.created_by === '1' && e.category === 'أتعاب ومشاوير'), 'بعد الصرف: مصروفان في الخادم (50 للطلب و30) باسم من صرف', ex.map((e) => [e.name, e.amount, e.order_id]));
  const t2 = (await txt(P, '#duesBox')).replace(/\s+/g, ' ');
  await goExp(P);
  const rowsTxt = (await txt(P, '#expensesTable tbody')).replace(/\s+/g, ' ');
  await goDues(P);
  ok(/أتعاب — حسين/.test(rowsTxt) && /له غير مصروف 0\.00/.test(t2) && /صُرف 80\.00/.test(t2) && /سجل الصرف \(2\)/.test(t2), 'الشاشة: المصروف ظاهر في قائمة المصروفات، والمستحق صار «صُرف 80.00» في السجل', { rowsTxt: rowsTxt.slice(0, 200), t2: t2.slice(0, 250) });
  // كشف PDF: ملف حقيقي يُنزَّل باسم الموظف
  await P.evaluate(() => {
    window.__dl = [];
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download) return orig.call(this);
      const name = this.download, href = this.href;
      window.__dl.push(fetch(href).then((r) => r.arrayBuffer()).then((b) => ({ name, size: b.byteLength, head: String.fromCharCode(...new Uint8Array(b).slice(0, 5)) })));
    };
    document.querySelector('[data-duepdf="2"]').click();
  });
  await P.waitForFunction(() => window.__dl && window.__dl.length > 0, { timeout: 60000 });
  const f = (await P.evaluate(() => Promise.all(window.__dl)))[0];
  ok(f && /^dues-حسين-/.test(f.name) && f.head === '%PDF-' && f.size > 5000, 'كشف PDF: ملف PDF حقيقي باسم الموظف', f);
  // الجوال: بلا تمرير أفقي
  await P.setViewport({ width: 375, height: 812 }); await sleep(500);
  if (process.env.DUES_SHOT) { await P.evaluate(() => { document.querySelectorAll('.hj-dim, .toast').forEach((e) => { e.style.display = 'none'; }); window.scrollTo(0, 0); }); await sleep(300); await P.screenshot({ path: process.env.DUES_SHOT }); }
  const ov = await P.evaluate(() => { const w = document.documentElement.clientWidth; return [...document.querySelectorAll('#duesBox *')].filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > w + 1).map((e) => e.tagName + '.' + e.className).slice(0, 4); });
  ok(!ov.length, 'الجوال 375px: بطاقة المستحقات بلا تمرير أفقي', ov);
  await P.setViewport({ width: 1280, height: 900 }); await sleep(300);
  // إلغاء الصرف
  await P.evaluate(() => { document.querySelector('.due-hist').open = true; document.querySelector('[data-dueunpay]').click(); });
  await P.waitForSelector('#cYes', { visible: true }); await click(P, '#cYes'); await sleep(1500);
  ok(DB.db.prepare("SELECT COUNT(*) n FROM staff_dues WHERE status = 'due'").get().n === 1 && DB.db.prepare('SELECT COUNT(*) n FROM expenses').get().n === 1, 'إلغاء صرف واحد: يُحذف مصروفه ويعود مستحقه غير مصروف');
  await P.browserContext().close();
  // المندوب: يرى مستحقاته للاطلاع فقط
  const { page: M } = await loginPage('husain');
  await goDues(M);
  const mt = (await txt(M, '#duesBox')).replace(/\s+/g, ' ');
  ok(/له غير مصروف/.test(mt) && !(await M.evaluate(() => !!document.querySelector('.due-chk, [data-duepay], [data-duepay1], [data-dueedit], [data-dueunpay]'))) && (await M.evaluate(() => document.getElementById('dueAdd').hidden)), 'المندوب: يرى مستحقاته بلا أزرار تسجيل أو صرف أو تعديل', mt.slice(0, 200));
  await M.browserContext().close();
} catch (e) {
  fail++; console.log('FAIL  استثناء: ' + (e && e.stack || e));
}
ok(!pageErrors.length, 'لا أخطاء JavaScript في الصفحة', pageErrors);
await browser.close();
server.close();
console.log(`\n=== staff-dues-ui: PASS=${pass}  FAIL=${fail} ===`);
process.exit(fail ? 1 : 0);
