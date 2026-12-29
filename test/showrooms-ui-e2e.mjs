/* المعارض — اختبار واجهة (أصله من اختبار مستحقات الموظفين) على الخادم الحقيقي وSQLite مؤقتة: تسجيل مستحقين لمندوب من الشاشة، تحديد وصرف،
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
const goSr = async (page) => { await page.evaluate(() => document.querySelector('#mainNav [data-page="showrooms"]').click()); await page.waitForFunction(() => document.getElementById('page-showrooms').classList.contains('active') && document.querySelectorAll('#srTabs [data-srtab]').length >= 3, { timeout: 15000 }); await sleep(400); };
const addOff = (d) => { const x = new Date(); x.setDate(x.getDate() + d); return x.toISOString().slice(0, 10); };
try {
  const { page: P } = await loginPage('owner');
  ok(await vis(P, '#mainNav [data-page="showrooms"]'), 'القائمة: قسم «المعارض» للمدير');
  await goSr(P);
  const tabs = await P.evaluate(() => [...document.querySelectorAll('#srTabs [data-srtab]')].map((b) => b.textContent.trim()));
  ok(tabs.join() === 'الملخص,المعرض الصغير,المعرض الكبير,الموظفون', 'التبويبات: الملخص والمعرضان الافتراضيان و«الموظفون»', tabs);
  // إضافة وثيقتين للمعرض الصغير: منتهية بعد 10 أيام، وسارية بعد سنتين
  await P.evaluate(() => [...document.querySelectorAll('#srTabs [data-srtab]')][1].click()); await sleep(600);
  const addDoc = async (type, num, exp) => {
    await click(P, '#srDocAdd'); await P.waitForSelector('#sdLabel', { visible: true });
    await P.evaluate((t, n, e) => { const s = document.getElementById('sdType'); s.value = t; s.dispatchEvent(new Event('change')); document.getElementById('sdNum').value = n; document.getElementById('sdExpiry').value = e; }, type, num, exp);
    await click(P, '#sdSave'); await waitModalClosed(P); await sleep(900);
  };
  await addDoc('municipal', 'B-4455', addOff(10));
  await addDoc('electric', '30012345', addOff(730));
  const db = JSON.parse(DB.db.prepare("SELECT data FROM showrooms WHERE name = 'المعرض الصغير'").get().data);
  ok(db.docs.length === 2 && db.docs[0].label === 'رخصة البلدية' && db.docs[0].number === 'B-4455' && db.docs[1].label === 'عداد الكهرباء', 'إضافة وثيقتين (رخصة البلدية وعداد الكهرباء) بأرقامهما وتواريخهما', db.docs.map((d) => [d.label, d.number, d.expiry]));
  // الملخص: الرخصة «باقٍ 10 أيام» في الأحداث المهمة، والعداد ضمن «كل الوثائق»
  await P.evaluate(() => document.querySelector('#srTabs [data-srtab="summary"]').click()); await sleep(600);
  const sum = (await txt(P, '#srBody')).replace(/\s+/g, ' ');
  ok(/تنتهي خلال 60 يوماً ?1/.test(sum) && /رخصة البلدية/.test(sum) && /باقٍ 10 أيام/.test(sum) && /كل الوثائق \(2\)/.test(sum), 'الملخص: الرخصة القريبة في «الأحداث المهمة» بعدد أيامها', sum.slice(0, 300));
  // الجرس: تنبيه بالرخصة
  const bell = await P.evaluate(() => { document.getElementById('btnNotif').click(); return new Promise((r) => setTimeout(() => r(document.getElementById('notifList').innerText), 600)); });
  ok(/تقترب نهاية «رخصة البلدية» — المعرض الصغير/.test(bell), 'جرس التنبيهات: «تقترب نهاية رخصة البلدية — المعرض الصغير»', bell.slice(0, 200));
  await P.keyboard.press('Escape'); await sleep(300);
  await P.evaluate(() => { if (!document.getElementById('notifPanel').hidden) document.getElementById('btnNotif').click(); }); await sleep(300);
  // «جددت»: سنة افتراضياً من تاريخ الانتهاء الحالي، ويمكن اختيار سنتين
  await P.evaluate(() => document.querySelector('[data-srrenew]').click()); await P.waitForSelector('#rnExpiry', { visible: true });
  const exp0 = addOff(10); const y1 = new Date(exp0 + 'T00:00:00'); y1.setMonth(y1.getMonth() + 12);
  const def = await P.evaluate(() => document.getElementById('rnExpiry').value);
  await P.evaluate(() => document.querySelector('[data-srm="24"]').click());
  const two = await P.evaluate(() => document.getElementById('rnExpiry').value);
  await P.evaluate(() => document.querySelector('[data-srm="12"]').click());
  ok(def.slice(0, 4) === String(y1.getFullYear()) && def.slice(5) === exp0.slice(5) && two.slice(0, 4) === String(y1.getFullYear() + 1), '«جددت»: المدة الافتراضية سنة من الانتهاء الحالي، وخيار سنتين يغيّر التاريخ', { exp0, def, two });
  await click(P, '#rnOk'); await waitModalClosed(P); await sleep(1200);
  const d2 = JSON.parse(DB.db.prepare("SELECT data FROM showrooms WHERE name = 'المعرض الصغير'").get().data).docs[0];
  const sum2 = (await txt(P, '#srBody')).replace(/\s+/g, ' ');
  ok(d2.expiry === def && d2.history.length === 1 && d2.history[0].from === exp0 && /تنتهي خلال 60 يوماً ?0/.test(sum2), 'بعد التجديد: الانتهاء الجديد محفوظ مع سجله، ولم تعد في «الأحداث المهمة»', { d2, s: sum2.slice(0, 120) });
  // إضافة معرض وتعديل اسمه
  await click(P, '#srAdd'); await P.waitForSelector('#sfName', { visible: true });
  await P.evaluate(() => { document.getElementById('sfName').value = 'معرض جدة'; }); await click(P, '#sfSave'); await waitModalClosed(P); await sleep(900);
  await click(P, '#srEdit'); await P.waitForSelector('#sfName', { visible: true });
  await P.evaluate(() => { document.getElementById('sfName').value = 'معرض جدة الجديد'; document.getElementById('sfAddr').value = 'جدة — التحلية'; }); await click(P, '#sfSave'); await waitModalClosed(P); await sleep(900);
  const tabs2 = await P.evaluate(() => [...document.querySelectorAll('#srTabs [data-srtab]')].map((b) => b.textContent.trim()));
  ok(tabs2.includes('معرض جدة الجديد') && /جدة — التحلية/.test(await txt(P, '#srBody')), 'إضافة معرض جديد وتعديل اسمه وعنوانه', tabs2);
  // الموظفون: إقامة لموظف بتاريخ انتهاء مكتوب بالهجري وتنبيه قبل 60 يوماً
  await P.evaluate(() => document.querySelector('#srTabs [data-srtab="staff"]').click()); await sleep(700);
  const staffTxt = (await txt(P, '#srBody')).replace(/\s+/g, ' ');
  ok(/المالك/.test(staffTxt) && /موظف/.test(staffTxt) && /حسين/.test(staffTxt), 'تبويب «الموظفون»: كل المستخدمين ولكل منهم «إضافة وثيقة»', staffTxt.slice(0, 200));
  // تاريخ هجري بعد نحو 40 يوماً: نحسبه من المتصفح نفسه (أم القرى)
  const target = addOff(40);
  const hij = await P.evaluate((d) => { const p = {}; new Intl.DateTimeFormat('en-u-ca-islamic-umalqura-nu-latn', { day: 'numeric', month: 'numeric', year: 'numeric' }).formatToParts(new Date(d + 'T12:00:00')).forEach((x) => { p[x.type] = x.value; }); return `${parseInt(p.year, 10)}/${p.month}/${p.day}`; }, target);
  await P.evaluate(() => document.querySelector('[data-srstaffadd="2"]').click()); await P.waitForSelector('#sdHijri', { visible: true });
  const pre = await P.evaluate(() => [document.getElementById('sdType').value, document.getElementById('sdLabel').value, document.getElementById('sdAlert').value]);
  await P.evaluate((h) => { document.getElementById('sdNum').value = '2412345678'; const x = document.getElementById('sdHijri'); x.value = h; x.dispatchEvent(new Event('input', { bubbles: true })); }, hij);
  const conv = await P.evaluate(() => [document.getElementById('sdExpiry').value, document.getElementById('sdHijriOut').textContent]);
  ok(pre.join() === 'iqama,الهوية / الإقامة,60' && conv[0] === target, 'إضافة وثيقة موظف: «الهوية / الإقامة» وتنبيه 60 يوماً افتراضياً، والهجري يتحوّل لميلادي', { pre, hij, conv, target });
  await click(P, '#sdSave'); await waitModalClosed(P); await sleep(1200);
  const g = DB.db.prepare('SELECT data FROM showrooms').all().map((r) => JSON.parse(r.data)).find((d) => d.kind === 'staff');
  ok(g && g.userId === '2' && g.docs[0].number === '2412345678' && g.docs[0].expiry === target && g.docs[0].alertDays === 60, 'الخادم: مجموعة وثائق للموظف وإقامته بتاريخها وتنبيهها', g);
  const card = (await txt(P, '#srBody')).replace(/\s+/g, ' ');
  ok(/هـ\)/.test(card) && /التنبيه قبل 60 يوماً/.test(card) && /باقٍ 40 يوماً/.test(card), 'بطاقة الإقامة: الهجري بجانب الميلادي وأيام التنبيه والمتبقي', card.slice(0, 300));
  // الملخص: الإقامة ضمن الأحداث المهمة باسم الموظف، والتصفية «الموظفون»
  await P.evaluate(() => document.querySelector('#srTabs [data-srtab="summary"]').click()); await sleep(600);
  await P.evaluate(() => document.querySelector('[data-srkind="staff"]').click()); await sleep(500);
  const sf = (await txt(P, '#srBody')).replace(/\s+/g, ' ');
  ok(/الهوية \/ الإقامة/.test(sf) && /حسين/.test(sf) && !/رخصة البلدية/.test(sf), 'الملخص بتصفية «الموظفون»: الإقامة فقط باسم الموظف (حسين)', sf.slice(0, 260));
  const bell2 = await P.evaluate(() => { document.getElementById('btnNotif').click(); return new Promise((r) => setTimeout(() => r(document.getElementById('notifList').innerText), 600)); });
  ok(/تقترب نهاية «الهوية \/ الإقامة» — حسين/.test(bell2), 'الجرس: تنبيه الإقامة (40 يوماً ضمن تنبيه 60) باسم الموظف', bell2.slice(0, 200));
  await P.evaluate(() => { if (!document.getElementById('notifPanel').hidden) document.getElementById('btnNotif').click(); }); await sleep(300);
  // الرئيسية: بطاقة «وثائق قريبة الانتهاء» فيها الإقامة، والضغط يفتح المعارض
  await P.evaluate(() => document.querySelector('#mainNav [data-page="home"]').click()); await sleep(1200);
  const hd = await P.evaluate(() => { const b = document.getElementById('homeDocs'); return { shown: !b.hidden, t: b.innerText.replace(/\s+/g, ' ') }; });
  ok(hd.shown && /وثائق قريبة الانتهاء/.test(hd.t) && /الهوية \/ الإقامة — حسين/.test(hd.t) && /باقٍ 40 يوماً/.test(hd.t), 'الرئيسية: بطاقة «وثائق قريبة الانتهاء» بالإقامة وأيامها', hd);
  await P.evaluate(() => document.querySelector('[data-hdoc]').click()); await sleep(900);
  ok(await P.evaluate(() => document.getElementById('page-showrooms').classList.contains('active')), 'الضغط على الوثيقة في الرئيسية يفتح «المعارض والوثائق»');
  await P.evaluate(() => document.querySelector('[data-srkind=""]').click()); await sleep(400);
  // PDF مع مشاركة واتساب
  ok(await vis(P, '#srPdf') && await vis(P, '#srWa'), 'كشف PDF وبجانبه «مشاركة واتساب»');
  await P.evaluate(() => {
    window.__dl = [];
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (!this.download) return orig.call(this); const name = this.download, href = this.href; window.__dl.push(fetch(href).then((r) => r.arrayBuffer()).then((b) => ({ name, size: b.byteLength, head: String.fromCharCode(...new Uint8Array(b).slice(0, 5)) }))); };
    document.querySelector('#srTabs [data-srtab="summary"]').click();
  }); await sleep(500);
  await click(P, '#srPdf');
  await P.waitForFunction(() => window.__dl && window.__dl.length > 0, { timeout: 60000 });
  const f = (await P.evaluate(() => Promise.all(window.__dl)))[0];
  ok(f && f.head === '%PDF-' && f.size > 5000, 'كشف المعارض: ملف PDF حقيقي', f);
  // الجوال
  await P.setViewport({ width: 375, height: 812 }); await sleep(500);
  if (process.env.SR_SHOT) { await P.evaluate(() => { document.querySelector('#srTabs [data-srtab="staff"]').click(); }); await sleep(700); await P.evaluate(() => { document.querySelectorAll('.hj-dim, .toast').forEach((e) => { e.style.display = 'none'; }); window.scrollTo(0, 0); }); await sleep(300); await P.screenshot({ path: process.env.SR_SHOT }); }
  const ov = await P.evaluate(() => { const w = document.documentElement.clientWidth; return [...document.querySelectorAll('#page-showrooms *')].filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > w + 1).map((e) => e.tagName + '.' + e.className).slice(0, 4); });
  ok(!ov.length, 'الجوال 375px: صفحة المعارض بلا تمرير أفقي', ov);
  await P.browserContext().close();
  // الموظف: لا يرى القسم والخادم يرفضه
  const { page: S } = await loginPage('staff1');
  ok(!(await vis(S, '#mainNav [data-page="showrooms"]')) && (await S.evaluate(() => fetch('/api/showrooms', { headers: { 'x-session-token': Store.token } }).then((r) => r.status))) === 403, 'الموظف: لا قسم «المعارض» والخادم يرفض (403)');
  await S.browserContext().close();
} catch (e) {
  fail++; console.log('FAIL  استثناء: ' + (e && e.stack || e));
}
ok(!pageErrors.length, 'لا أخطاء JavaScript في الصفحة', pageErrors);
await browser.close();
server.close();
console.log(`\n=== showrooms-ui: PASS=${pass}  FAIL=${fail} ===`);
process.exit(fail ? 1 : 0);
