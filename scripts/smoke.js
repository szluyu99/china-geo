#!/usr/bin/env node
/**
 * 冒烟测试：无第三方依赖。
 * 用本机 Chrome 的 DevTools 协议打开单文件成品，检查「画出来了 / 标签不重叠 / 能点 / 能搜 / 主题会换 / 深链接生效」。
 * 用法：node scripts/smoke.js [file|url]      缺省用 dist/china-geo.html
 * 指定浏览器：CHROME=/path/to/chrome node scripts/smoke.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const target = process.argv[2] || 'file://' + path.join(root, 'dist/china-geo.html');
const CHROME_CANDIDATES = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
].filter(Boolean);

const exe = CHROME_CANDIDATES.find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } });
if (!exe) { console.error('✗ 找不到 Chrome，可用 CHROME=... 指定'); process.exit(1); }

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cngeo-smoke-'));
const chrome = spawn(exe, [
  '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--allow-file-access-from-files', '--window-size=1440,900', 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] });

const fails = [];
const ok = (cond, msg, extra) => { if (!cond) fails.push(msg + (extra ? ` → ${JSON.stringify(extra)}` : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function browserWS() {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('等待 DevTools 端口超时')), 20000);
    chrome.stderr.on('data', (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    chrome.on('exit', (code) => { clearTimeout(timer); reject(new Error('Chrome 提前退出 ' + code)); });
  });
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.errors = []; }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('WebSocket 连接失败')); });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && c.pending.has(msg.id)) {
        const { res, rej } = c.pending.get(msg.id);
        c.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message)); else res(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        c.errors.push('异常：' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        c.errors.push('console.error：' + msg.params.args.map((a) => a.value ?? a.description).join(' '));
      }
    };
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); rej(new Error(method + ' 超时')); } }, 30000);
    });
  }
  async eval(body) {
    const r = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async waitFor(expr, timeout = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const v = await this.eval(`return !!(${expr});`).catch(() => false);
      if (v) return true;
      await sleep(120);
    }
    throw new Error('等待超时：' + expr);
  }
}

(async () => {
  let cdp;
  try {
    const ws = await browserWS();
    const origin = ws.replace('ws://', 'http://').replace(/\/devtools\/.*$/, '');
    const list = await (await fetch(origin + '/json/list')).json();
    const page = list.find((t) => t.type === 'page');
    cdp = await CDP.connect(page.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

    await cdp.send('Page.navigate', { url: target });
    await cdp.waitFor('window.__DBG && window.__DBG.DEBUG.labels.length > 0', 20000);
    // 首次来访会弹五步导览，先关掉，避免它改视图影响断言
    await cdp.eval(`
      const sk = document.querySelector('.tour.is-on [data-act="skip"]');
      if (sk) sk.click();
      try { localStorage.setItem('cn-geo:tour:v1', '1'); } catch (e) {}
      return 1;
    `);
    await sleep(250);
    await sleep(600);

    const base = await cdp.eval(`
      return {
        labels: window.__DBG.DEBUG.labels.length,
        overlaps: window.__DBG.overlaps().n,
        tabs: [...document.querySelectorAll('#tabs .tab')].length,
        themes: [...document.querySelectorAll('#themer button')].length,
        canvas: (() => { const c = document.querySelector('#map'); return c.width > 300 && c.height > 300; })(),
        overflow: document.documentElement.scrollWidth <= window.innerWidth + 1
      };
    `);
    ok(base.canvas, '地图画布没有尺寸');
    ok(base.labels >= 28, '省份标签缺失', base.labels);
    ok(base.overlaps === 0, '省份标签重叠', base.overlaps);
    ok(base.tabs === 9, '视图数量不对', base.tabs);
    ok(base.themes === 3, '主题数量不对', base.themes);
    ok(base.overflow, '出现横向溢出');

    // 六个视图：标签不重叠
    for (const t of ['landform', 'climate', 'agri', 'water', 'notes', 'quiz', 'explore']) {
      await cdp.eval(`document.querySelector('#tabs .tab[data-tab="${t}"]').click(); return 1;`);
      await sleep(350);
      const o = await cdp.eval(`return { ov: window.__DBG.overlaps().n, tab: window.__DBG.state.tab };`);
      ok(o.ov === 0, `${t} 视图标签重叠 ${o.ov} 处`);
      ok(o.tab === t, `${t} 视图没切换成功`);
    }

    // 点击省份
    const pt = await cdp.eval(`
      const [x, y] = window.__DBG.screen(113.4, 23.4);
      const r = document.querySelector('#map').getBoundingClientRect();
      return [Math.round(r.left + x), Math.round(r.top + y)];
    `);
    await cdp.eval(`
      const c = document.querySelector('#map');
      const opts = { clientX: ${pt[0]}, clientY: ${pt[1]}, bubbles: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1 };
      c.dispatchEvent(new PointerEvent('pointerdown', opts));
      c.dispatchEvent(new PointerEvent('pointerup', opts));
      return 1;
    `);
    await sleep(400);
    const sel = await cdp.eval(`return { name: window.__DBG.state.selected, head: (document.querySelector('#panel h2') || {}).textContent || '' };`);
    ok(!!sel.name, '点击地图没有选中省份');
    ok(!/undefined|NaN|\[object/.test(sel.head), '详情面板出现异常文本', sel.head);

    // 搜索
    const search = await cdp.eval(`
      const inp = document.querySelector('#search');
      inp.value = '长江';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      return document.querySelectorAll('#searchResults button').length;
    `);
    ok(search >= 1, '搜索「长江」没有结果');

    // 拼音搜索
    const py = await cdp.eval(`
      const inp = document.querySelector('#search');
      inp.value = 'sc';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      const b = document.querySelector('#searchResults button');
      return { n: document.querySelectorAll('#searchResults button').length, t: b ? b.textContent : '' };
    `);
    ok(py.n >= 1 && /四川/.test(py.t), '拼音搜索 sc 没命中四川省', py);

    // 搜索扩展到铁路 / 港口 / 能源基地 / 城市
    const srch2 = await cdp.eval(`
      const ask = async (s, kind) => {
        const inp = document.querySelector('#search');
        inp.value = s; inp.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 200));
        const bs = [...document.querySelectorAll('#searchResults button')];
        const hit = bs.find((b) => (b.querySelector('.sr-k') || {}).textContent === kind && b.textContent.includes(s));
        if (!hit) return { n: bs.length, text: bs.map((b) => b.textContent).join('|') };
        hit.click();
        await new Promise((r) => setTimeout(r, 700));
        return { tab: __DBG.state.tab, infra: __DBG.state.selectedInfra, sel: __DBG.state.selected, n: bs.length };
      };
      const rail = await ask('京广高铁', '铁路');
      const port = await ask('秦皇岛', '港口');
      const base = await ask('大同', '能源');
      const city = await ask('深圳', '城市');
      // 复原视图，后面的用例按 1 倍镜头点地图
      const cb = document.querySelector('[data-layer="cities"]');
      if (cb.checked) { cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
      document.querySelector('#tabs .tab[data-tab="explore"]').click();
      await new Promise((r) => setTimeout(r, 700));
      return { rail, port, base, city };
    `);
    ok(srch2.rail.infra && /京广/.test(srch2.rail.infra.name) && srch2.rail.tab === 'transport', '搜索铁路没跳到交通视图并选中', srch2.rail);
    ok(srch2.port.infra && srch2.port.infra.kind === 'port', '搜索港口没选中港口', srch2.port);
    ok(srch2.base.infra && srch2.base.infra.kind === 'base' && srch2.base.tab === 'energy', '搜索能源基地没跳到能源视图并选中', srch2.base);
    ok(srch2.city.sel === '广东省' && srch2.city.tab === 'explore', '搜索城市没跳到所属省份', srch2.city);

    // 城市图层
    const city = await cdp.eval(`
      const cb = document.querySelector('[data-layer="cities"]');
      cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 400));
      return { on: window.__DBG.state.layers.cities, n: window.__DBG.DEBUG.labels.length, ov: window.__DBG.overlaps().n };
    `);
    ok(city.on && city.n > 40, '城市图层没有增加标签', city);
    ok(city.ov === 0, '城市图层开启后标签重叠', city);
    await cdp.eval(`const cb = document.querySelector('[data-layer="cities"]'); cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); return 1;`);

    // 地形晕渲：默认在「地势」视图开启，切换后画面真的变化
    const hill = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="landform"]').click();
      await new Promise((r) => setTimeout(r, 700));
      const snap = () => {
        const c = document.querySelector('#map'); const g = c.getContext('2d');
        return g.getImageData(0, 0, c.width, c.height).data;
      };
      const sum = (d) => { let s = 0; for (let i = 0; i < d.length; i += 4 * 7) s += d[i] + d[i + 1] + d[i + 2]; return s; };
      const before = sum(snap());
      const cb = document.querySelector('[data-layer="hill"]');
      cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const off = sum(snap());
      cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const on = sum(snap());
      return { on: window.__DBG.state.layers.hill, delta: Math.abs(on - off), same: on === off, labels: window.__DBG.DEBUG.labels.length, ov: window.__DBG.overlaps().n };
    `);
    ok(hill.on, '地势视图没有默认开启地形晕渲', hill);
    ok(!hill.same && hill.delta > 0, '开关地形晕渲后画面没有变化', hill);
    ok(hill.ov === 0, '晕渲视图标签重叠', hill);

    // 省份详情：缩略轮廓 + 三条排名
    const outline = await cdp.eval(`
      const p = window.__DBG.screen(103.0, 31.0);
      const r = document.querySelector('#map').getBoundingClientRect();
      const c = document.querySelector('#map');
      const opts = { clientX: r.left + p[0], clientY: r.top + p[1], bubbles: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1 };
      c.dispatchEvent(new PointerEvent('pointerdown', opts));
      c.dispatchEvent(new PointerEvent('pointerup', opts));
      await new Promise((res) => setTimeout(res, 350));
      const svg = document.querySelector('#panel .prov-svg');
      const path = svg && svg.querySelector('path');
      const bars = document.querySelectorAll('#panel .bar-row').length;
      const delta = document.querySelector('#panel .bar-row.is-delta .bar-fill');
      const dLab = document.querySelector('#panel .bar-row.is-delta b');
      return { name: window.__DBG.state.selected, d: path ? path.getAttribute('d').length : 0, bars, box: svg ? Math.round(svg.getBoundingClientRect().width) : 0,
        dCls: delta ? delta.className : '', dW: delta ? Math.round(parseFloat(delta.style.width) * 10) / 10 : 0,
        dTxt: dLab ? dLab.textContent : '', dNote: (document.querySelector('#panel .bar-row.is-delta .bar-note') || {}).textContent || '' };
    `);
    ok(outline.d > 200 && outline.box > 20, '省份详情没有画出轮廓缩略图', outline);
    ok(outline.bars >= 3, '省份详情缺少排名条', outline);
    // 十年人口变化：四川 2010 8041.82 万 → 2020 8367 万，应显示 +4.0% 的绿色条
    ok(/\d/.test(outline.dTxt), '省份详情缺少十年人口变化条', outline);
    ok(/is-up|is-down/.test(outline.dCls) && outline.dW > 0, '十年人口变化条没有方向或宽度', outline);
    ok(/2010|七普|六普/.test(outline.dNote), '十年人口变化条缺少口径说明：' + outline.dNote, outline);

    // 河流纵剖面：细节页里要有距离—海拔曲线和结论
    const river = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="water"]').click();
      await new Promise((r) => setTimeout(r, 450));
      // 深链接用例可能已经把某条河的详情打开了，先退回列表再点，避免点到「取消选中」
      const back0 = document.querySelector('#backWater');
      if (back0) { back0.click(); await new Promise((r) => setTimeout(r, 220)); }
      const rb = document.querySelector('[data-river="长江"]');
      if (!rb) return { err: 'no river btn', sel: __DBG.state.selectedRiver, tab: __DBG.state.tab };
      rb.click();
      await new Promise((r) => setTimeout(r, 420));
      const rp = document.querySelector('#panel .rp');
      const nt = document.querySelector('#panel .rp-note');
      const info = {
        has: !!rp,
        label: rp ? rp.getAttribute('aria-label') : null,
        dots: rp ? rp.querySelectorAll('circle').length : 0,
        note: nt ? nt.textContent : null
      };
      const back = document.querySelector('#backWater');
      if (back) back.click();
      return info;
    `);
    ok(river.has && /落差约/.test(river.label || ''), '河流详情缺少纵剖面', river);
    ok(river.dots >= 8 && /平均坡降/.test(river.note || ''), '河流纵剖面缺少读数', river);

    // 河流条目数（13 条：长江/黄河/珠江/黑龙江/雅鲁藏布江/塔里木河/松花江/辽河/海河/钱塘江/闽江/南渡江/浊水溪）
    const rivers = await cdp.eval(`
      const back0 = document.querySelector('#backWater');
      if (back0) { back0.click(); await new Promise((r) => setTimeout(r, 240)); }
      const btns = [...document.querySelectorAll('#panel [data-river]')];
      const names = btns.map((b) => b.getAttribute('data-river'));
      // 新补的海河也要能打开纵剖面
      const hai = document.querySelector('#panel [data-river="海河"]');
      let haiOk = false;
      if (hai) {
        hai.click();
        await new Promise((r) => setTimeout(r, 420));
        const rp = document.querySelector('#panel .rp');
        const nt = document.querySelector('#panel .rp-note') || {};
        haiOk = !!rp && /落差约/.test(rp.getAttribute('aria-label') || '') && /平均坡降/.test(nt.textContent || '');
        const b2 = document.querySelector('#backWater'); if (b2) b2.click();
      }
      return { n: btns.length, names, hai: haiOk };
    `);
    ok(rivers.n >= 13 && ['海河', '钱塘江', '南渡江', '浊水溪'].every((x) => rivers.names.includes(x)),
      '河流清单少于 13 条或缺少新补的河：' + (rivers.names || []).join(','), rivers);
    ok(rivers.hai, '海河缺少纵剖面读数', rivers);

    // A4 打印版式：地图高度按 110mm 排，且不横向溢出
    const pr = await cdp.eval(`
      const r = document.querySelector('#mapwrap').getBoundingClientRect();
      const tabs = getComputedStyle(document.querySelector('#tabs')).display;
      return { mapH: Math.round(r.height), tabsHidden: tabs === 'none', overflow: document.documentElement.scrollWidth - window.innerWidth, printBtn: !!document.querySelector('#printBtn') };
    `);
    ok(pr.printBtn, '缺少打印按钮');

    // 复制链接与斜杠聚焦搜索
    const share = await cdp.eval(`
      const inp = document.querySelector('#search');
      inp.blur();
      document.body.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
      const focused = document.activeElement === inp;
      document.querySelector('#copyLink').click();
      await new Promise((r) => setTimeout(r, 350));
      const fl = document.querySelector('#flash');
      const out = { focused, msg: fl ? fl.textContent : '', on: fl ? fl.classList.contains('is-on') : false };
      inp.blur();
      return out;
    `);
    ok(share.focused, '按 / 没有聚焦搜索框', share);
    ok(share.on && /复制|链接/.test(share.msg), '复制链接没有给出提示', share);

    // 速记页五张示意图（四张小图 + 一张整行的资源流向图）
    const figs = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="notes"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const fs = [...document.querySelectorAll('.k-fig')];
      let boxed = 0;
      for (const f of fs) { const u = f.querySelector('use'); try { if (u.getBBox().width > 80) boxed++; } catch (e) {} }
      const wide = document.querySelector('.k-fig.is-wide');
      return { n: fs.length, boxed, wide: !!wide, flows: document.querySelectorAll('.kf-flow-name').length, texts: document.querySelectorAll('.k-fig text').length };
    `);
    ok(figs.n === 5 && figs.boxed === 5, '速记页五张示意图没有画出来', figs);
    ok(figs.wide && figs.flows === 4, '资源—工业—消费流向图缺少四条流向', figs);
    ok(figs.texts >= 14, '示意图缺少标注', figs);

    // 数据口径卡：来源表 / 算法折叠 / 已知误差都要在
    const src = await cdp.eval(`
      const c = document.querySelector('#kSrc');
      const rows = c ? [...c.querySelectorAll('.k-src-t tbody tr')].map(tr => tr.children[0].textContent) : [];
      return { has: !!c, rows: rows.length, first: rows[0] || '',
        methods: c ? c.querySelectorAll('.k-src-m details').length : 0,
        limits: c ? c.querySelectorAll('.k-src-l li').length : 0,
        ovX: document.documentElement.scrollWidth - innerWidth };
    `);
    ok(src.has && src.rows >= 8, '速记页缺少数据口径表', src);
    ok(src.methods >= 4 && src.limits >= 3, '数据口径缺少算法说明或已知误差', src);
    ok(src.ovX === 0, '数据口径表有横向溢出', src);

    // 关于弹窗 →「看完整数据口径」应跳到速记页并滚到卡片
    const jump = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="explore"]').click();
      await new Promise((r) => setTimeout(r, 300));
      document.querySelector('#aboutBtn').click();
      await new Promise((r) => setTimeout(r, 250));
      const opened = document.querySelector('#about').open;
      const btn = document.querySelector('#aboutJump');
      if (!btn) return { opened, hasBtn: false };
      btn.click();
      await new Promise((r) => setTimeout(r, 900));
      const c = document.querySelector('#kSrc');
      const b = c ? c.getBoundingClientRect() : null;
      const kn = document.querySelector('#knowledge');
      return { opened, hasBtn: true, tab: __DBG.state.tab, dlgOpen: document.querySelector('#about').open,
        top: b ? +b.top.toFixed(1) : null, vh: innerHeight, knTop: kn ? kn.scrollTop : null,
        inView: b ? (b.top > -80 && b.top < innerHeight - 120) : false };
    `);
    ok(jump.opened && jump.hasBtn && !jump.dlgOpen && jump.tab === 'notes', '关于弹窗的数据口径跳转不正常', jump);
    ok(jump.inView, '跳转后没有滚到数据口径卡', jump);

    // 等温线：切换后画面变化，且 11 条线都有标注
    const iso = await cdp.eval(`
      // 前面的用例可能停在闯关里，先退出来再切视图
      for (let i = 0; i < 3 && __DBG.state.quiz && __DBG.state.quiz.active; i++) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((r) => setTimeout(r, 120));
      }
      const tabBtn = document.querySelector('#tabs .tab[data-tab="climate"]');
      if (!tabBtn) return { err: 'no tab', tabs: document.querySelectorAll('#tabs .tab').length, body: document.body.dataset.tab, tab: __DBG.state.tab };
      tabBtn.click();
      await new Promise((r) => setTimeout(r, 500));
      const isoBtn = document.querySelector('[data-iso="jan"]');
      if (!isoBtn) return { err: 'no iso btn', tab: __DBG.state.tab, panel: (document.querySelector('#panel h2') || {}).textContent };
      const c = document.querySelector('#map'); const g = c.getContext('2d');
      const a = g.getImageData(0, 0, c.width, c.height).data;
      isoBtn.click();
      await new Promise((r) => setTimeout(r, 700));
      const b = g.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i+1] - b[i+1]) + Math.abs(a[i+2] - b[i+2]) > 24) n++;
      const lines = __DBG.iso('jan');
      const placed = __DBG.isoLabels().filter((l) => l.placed).length;
      return { changed: n, levels: lines.length, placed, pts: lines.reduce((s2, l) => s2 + l.pts, 0) };
    `);
    ok(iso.changed > 5000, '1 月等温线没有画出来', iso);
    ok(iso.levels === 11 && iso.pts > 2000, '等温线条数或路径异常', iso);
    ok(iso.placed >= 8, '等温线标注缺失', iso);

    // 气泡图：切到人口后画面出现气泡
    const bub = await cdp.eval(`
      for (let i = 0; i < 3 && !document.querySelector('[data-bubble]'); i++) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        document.querySelector('#tabs .tab[data-tab="explore"]').click();
        await new Promise((r) => setTimeout(r, 250));
      }
      const bubBtn = document.querySelector('[data-bubble="pop"]');
      if (!bubBtn) return { err: 'no bubble btn', selected: __DBG.state.selected };
      const c = document.querySelector('#map'); const g = c.getContext('2d');
      const a = g.getImageData(0, 0, c.width, c.height).data;
      bubBtn.click();
      await new Promise((r) => setTimeout(r, 600));
      const b = g.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i+1] - b[i+1]) + Math.abs(a[i+2] - b[i+2]) > 20) n++;
      const on = __DBG.state.bubble;
      const off = document.querySelector('[data-bubble=""]');
      if (off) off.click();
      const offI = document.querySelector('[data-iso=""]');
      if (offI) offI.click();
      return { changed: n, bubble: on };
    `);
    ok(bub.bubble === 'pop', '气泡图按钮没有生效', bub);
    ok(bub.changed > 3000, '人口气泡图没有画出来', bub);

    // 人口变化着色：地图分档、图例 6 档、面板给出两端、写进地址栏
    const pop = await cdp.eval(`
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.querySelector('#tabs .tab[data-tab="explore"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const c = document.querySelector('#map'), g = c.getContext('2d');
      const a = g.getImageData(0, 0, c.width, c.height).data;
      document.querySelector('[data-fill="popchg"]').click();
      await new Promise((r) => setTimeout(r, 750));
      const b = g.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 20) n++;
      return { fill: __DBG.state.fill, changed: n,
        h2: (document.querySelector('#panel h2') || {}).textContent || '',
        legend: document.querySelectorAll('#legend .legend-row').length,
        legendN: [...document.querySelectorAll('#legend .legend-row[data-n]')].reduce((s, e) => s + (+e.dataset.n || 0), 0),
        firstLeg: (document.querySelector('#legend .legend-row') || {}).textContent || '',
        lists: document.querySelectorAll('#panel [data-pop]').length,
        url: location.search };
    `);
    ok(pop.fill === 'popchg' && pop.changed > 3000, '人口变化着色没有改变地图', pop);
    ok(/人往哪里走/.test(pop.h2) && pop.lists >= 10, '人口变化面板没有增速两端列表', pop);
    ok(pop.legend === 6 && /15%/.test(pop.firstLeg), '人口变化图例不是 6 档', pop);
    ok(pop.legendN === 34, '人口变化图例的分类计数不对（应有 31 省 + 港澳台）', pop);
    ok(/fill=popchg/.test(pop.url), '人口变化没写进地址栏', pop);
    await cdp.eval(`document.querySelector('[data-fill="region"]').click(); return 1;`);
    await sleep(250);

    // 动态层：水系视图两帧之间画面会变
    const anim = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="water"]').click();
      await new Promise((r) => setTimeout(r, 700));
      const c = document.querySelector('#map'); const g = c.getContext('2d');
      // 无头环境里 rAF 偶尔会被节流，多试几次取最大值
      let best = 0;
      for (let attempt = 0; attempt < 3; attempt++) {
        const a = g.getImageData(0, 0, c.width, c.height).data;
        await new Promise((r) => setTimeout(r, 420));
        const b = g.getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i+1] - b[i+1]) + Math.abs(a[i+2] - b[i+2]) > 24) n++;
        if (n > best) best = n;
      }
      return { changed: best };
    `);
    ok(anim.changed > 200, '水系视图的河流流动没有动起来', anim);

    // 鼠标读数：经纬度 + 海拔
    const ro = await cdp.eval(`
      const [x, y] = window.__DBG.screen(104.07, 30.57);
      const r = document.querySelector('#map').getBoundingClientRect();
      const c = document.querySelector('#map');
      c.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + x, clientY: r.top + y, bubbles: true, pointerId: 1, pointerType: 'mouse' }));
      await new Promise((res) => setTimeout(res, 200));
      const el = document.querySelector('#readout');
      return { on: el.classList.contains('is-on'), txt: el.textContent };
    `);
    ok(ro.on && /°E/.test(ro.txt) && /°N/.test(ro.txt), '鼠标读数没有出现经纬度', ro);
    ok(/海拔|海域/.test(ro.txt), '鼠标读数缺少海拔', ro);

    // 错题本：写入一条错题 → 闯关页出现「只考错题」
    const wb = await cdp.eval(`
      localStorage.setItem('cn-geo:wrong:v1', JSON.stringify([
        { k: 'click:甘肃省', type: 'click', prompt: '在地图上找到：甘肃省', answer: '', options: null, why: '', meta: '', name: '甘肃省', misses: 1, ts: Date.now() }
      ]));
      document.querySelector('#tabs .tab[data-tab="quiz"]').click();
      await new Promise((res) => setTimeout(res, 300));
      const btn = document.querySelector('#wrongPick [data-mode="wrong"]');
      const label = btn ? btn.textContent : '';
      btn && btn.click();
      await new Promise((res) => setTimeout(res, 300));
      const prompt = (document.querySelector('.quiz-q') || {}).textContent || '';
      const type = window.__DBG.state.quiz && window.__DBG.state.quiz.mode;
      localStorage.removeItem('cn-geo:wrong:v1');
      return { label, prompt, type };
    `);
    ok(/只考错题/.test(wb.label), '闯关页没有错题本入口', wb);
    ok(wb.type === 'wrong' && /甘肃省/.test(wb.prompt), '错题本模式没有只考错题', wb);

    // 闯关成绩：答完一轮写入本机，结果页有历史最好，首页显示该模式成绩
    const qst = await cdp.eval(`
      localStorage.removeItem('cn-geo:quiz-stats:v1');
      document.querySelector('#tabs .tab[data-tab="quiz"]').click();
      await new Promise((r) => setTimeout(r, 350));
      document.querySelector('[data-mode="fact"]').click();
      await new Promise((r) => setTimeout(r, 250));
      for (let i = 0; i < 14; i++) {
        const o = document.querySelector('.quiz-opts button:not([disabled])');
        if (o) { o.click(); await new Promise((r) => setTimeout(r, 180)); }
        const nb = document.querySelector('#nextBtn');
        if (nb) { nb.click(); await new Promise((r) => setTimeout(r, 180)); }
        if (!document.querySelector('.quiz-q')) break;
      }
      await new Promise((r) => setTimeout(r, 300));
      const hist = (document.querySelector('.quiz-hist') || {}).textContent || '';
      const stored = JSON.parse(localStorage.getItem('cn-geo:quiz-stats:v1') || '{}');
      const back = document.querySelector('#switchMode');
      if (back) { back.click(); await new Promise((r) => setTimeout(r, 350)); }
      const label = (document.querySelector('[data-mode="fact"]') || {}).textContent || '';
      return { hist, stored, label };
    `);
    ok(/历史最好/.test(qst.hist) && /第 1 轮/.test(qst.hist), '闯关结果页没有历史最好', qst);
    ok(qst.stored.fact && qst.stored.fact.plays === 1, '闯关成绩没有存进本机', qst.stored);
    ok(/最好 \d+\/10 · 1 轮/.test(qst.label), '闯关首页没有显示该模式的成绩', qst.label);
    await cdp.eval(`document.querySelector('#tabs .tab[data-tab="explore"]').click(); return 1;`);
    await sleep(300);

    // 主题
    const bright = [];
    for (const t of ['night', 'paper', 'day']) {
      await cdp.eval(`document.querySelector('#themer button[data-theme="${t}"]').click(); return 1;`);
      await sleep(400);
      bright.push(await cdp.eval(`
        const c = document.querySelector('#map'), g = c.getContext('2d');
        const d = g.getImageData(0, 0, c.width, c.height).data;
        let s = 0, n = 0;
        for (let i = 0; i < d.length; i += 4 * 101) { s += 0.2126*d[i] + 0.7152*d[i+1] + 0.0722*d[i+2]; n++; }
        return Math.round(s / n);
      `));
    }
    ok(bright[0] + 40 < bright[2], '夜间与白昼主题亮度没有明显差异', bright);

    // 等降水量线：4 条线（200/400/800/1600），400 与 800 加粗
    const ppt = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="climate"]').click();
      await new Promise((r) => setTimeout(r, 600));
      const c = document.querySelector('#map'), g = c.getContext('2d');
      const off = document.querySelector('[data-iso=""]');
      if (off) off.click();
      await new Promise((r) => setTimeout(r, 400));
      const a = g.getImageData(0, 0, c.width, c.height).data;
      document.querySelector('[data-iso="ppt"]').click();
      await new Promise((r) => setTimeout(r, 800));
      const b = g.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i]-b[i]) + Math.abs(a[i+1]-b[i+1]) + Math.abs(a[i+2]-b[i+2]) > 24) n++;
      const ls = __DBG.iso('ppt') || [];
      const lab = __DBG.isoLabels().filter(l => l.placed).length;
      return { iso: __DBG.state.iso, levels: ls.length, lines: ls.map(l => l.v + ':' + l.n).join(','), changed: n, lab };
    `);
    ok(ppt.iso === 'ppt', '年降水量线没有生效', ppt);
    ok(ppt.levels === 4, '年降水量线应该 4 条（200/400/800/1600）', ppt);
    ok(ppt.lab >= 4, '年降水量线标注没放上去', ppt);
    ok(ppt.changed > 5000, '切换年降水量线后画面没变化', ppt);

    // 省际对比：选第一个省 → 点「与另一省对比」→ 再点第二个省 → 弹窗出现对比表
    const cmp = await cdp.eval(`
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      // 前面的缩放用例可能把视图留在 1.35 倍，点 picking 之前先按 0 复位，
      // 否则 113.26°E 会落到画布外，点不中广东（测试自身的前置条件，不是页面 bug）
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
      document.querySelector('#tabs .tab[data-tab="explore"]').click();
      await new Promise((r) => setTimeout(r, 500));
      const pick = async (lon, lat) => {
        const p = __DBG.screen(lon, lat), b = document.querySelector('#map').getBoundingClientRect();
        const o = { clientX: b.left + p[0], clientY: b.top + p[1], bubbles: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1 };
        const c = document.querySelector('#map');
        c.dispatchEvent(new PointerEvent('pointerdown', o));
        c.dispatchEvent(new PointerEvent('pointerup', o));
        await new Promise((r) => setTimeout(r, 380));
      };
      await pick(104.07, 30.57);
      const hasBtn = !!document.querySelector('#cmpProv');
      const first = __DBG.state.selected;
      document.querySelector('#cmpProv').click();
      await new Promise((r) => setTimeout(r, 200));
      const hintOn = document.querySelector('#cmpHint').classList.contains('is-on');
      await pick(113.26, 23.13);
      await new Promise((r) => setTimeout(r, 500));
      const dlg = document.querySelector('#cmp');
      const out = { dbgK: __DBG.state.view.k, dbgSel2: __DBG.state.selected, dbgRect: (() => { const bb = document.querySelector('#map').getBoundingClientRect(); return [Math.round(bb.width), Math.round(bb.height)]; })(), dbgIso: __DBG.state.iso, dbgRiver: __DBG.state.selectedRiver, first, hasBtn, hintOn, open: dlg.open, rows: document.querySelectorAll('#cmp .cmp-row').length,
        names: [...document.querySelectorAll('#cmp .cmp-name')].map(e => e.textContent).join('/'),
        note: (document.querySelector('#cmp .cmp-note') || {}).textContent || '',
        longRows: [...document.querySelectorAll('#cmp .cmp-long')].map(e => e.textContent),
        foot: [...document.querySelectorAll('#cmp .cmp-line')].map(e => e.textContent).join('|'),
        bg: getComputedStyle(dlg).backgroundColor,
        labs: [...document.querySelectorAll('#cmp .cmp-lab')].map(e => e.textContent) };
      dlg.close();
      return out;
    `);
    ok(cmp.hasBtn && cmp.hintOn, '省际对比入口或提示不正常', cmp);
    ok(cmp.open && cmp.rows >= 4, '省际对比弹窗没画出来', cmp);
    ok(/倍/.test(cmp.note), '省际对比缺少结论文案', cmp);
    // 倍数必须带方向：面积大的是四川，应说成「四川的面积是广东的 2.70 倍」
    ok(/四川省的面积是广东省的 2\.70 倍/.test(cmp.note), '省际对比的倍数方向反了：' + cmp.note, cmp);
    ok(cmp.longRows.length >= 2 && cmp.longRows.includes('长江'), '省际对比缺少河流/山脉行：' + cmp.longRows.join(','), cmp);
    ok(cmp.labs.some((t) => /人口变化/.test(t)), '省际对比缺少十年人口变化行：' + cmp.labs.join(','), cmp);
    ok(/\+2,171 万/.test(cmp.note + cmp.longRows.join(' ')), '省际对比的广东十年人口增量不对：' + cmp.note, cmp);
    ok(/水稻/.test(cmp.foot) && !/\brice\b/.test(cmp.foot), '省际对比的作物显示成了英文 id：' + cmp.foot, cmp.foot);
    ok(!/rgba\(0, 0, 0, 0\)|transparent/.test(cmp.bg), '省际对比弹窗背景是透明的，地图会透过来：' + cmp.bg, cmp.bg);

    // 三列对比：两省弹窗里「再加入一个省」→ 点第三个省 → 三列并排
    const cmp3 = await cdp.eval(`
      document.querySelector('#cmp').close();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
      document.querySelector('#tabs .tab[data-tab="explore"]').click();
      await new Promise((r) => setTimeout(r, 450));
      const pick = async (lon, lat) => {
        const p = __DBG.screen(lon, lat), b = document.querySelector('#map').getBoundingClientRect();
        const o = { clientX: b.left + p[0], clientY: b.top + p[1], bubbles: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1 };
        const c = document.querySelector('#map');
        c.dispatchEvent(new PointerEvent('pointerdown', o));
        c.dispatchEvent(new PointerEvent('pointerup', o));
        await new Promise((r) => setTimeout(r, 380));
      };
      await pick(104.07, 30.57);
      document.querySelector('#cmpProv').click();
      await pick(113.26, 23.13);
      await new Promise((r) => setTimeout(r, 450));
      const addBtn = document.querySelector('[data-cmp-add]');
      if (addBtn) addBtn.click();
      await new Promise((r) => setTimeout(r, 250));
      const hint = document.querySelector('#cmpHint').textContent;
      await pick(120.15, 30.27);
      await new Promise((r) => setTimeout(r, 500));
      return { hasAdd: !!addBtn, open: document.querySelector('#cmp').open, hint,
        names: [...document.querySelectorAll('#cmp .cmp-name')].map((e) => e.textContent),
        three: document.querySelectorAll('#cmp .cmp-row.is-three').length,
        note: (document.querySelector('#cmp .cmp-note') || {}).textContent || '',
        url: location.search };
    `);
    ok(cmp3.hasAdd, '两省对比里没有「再加入一个省」按钮', cmp3);
    ok(/已选 四川省、广东省/.test(cmp3.hint), '加入第三省后提示文案不对', cmp3.hint);
    ok(cmp3.open && cmp3.names.join('/') === '四川省/广东省/浙江省', '三列对比没打开或省份不对', cmp3);
    ok(cmp3.three >= 6, '三列对比的行没有排成三列', cmp3);
    ok(/面积最大的是/.test(cmp3.note) && /人口最多的是/.test(cmp3.note), '三列对比缺少结论', cmp3);
    ok(/vs2=/.test(cmp3.url), '三列对比没写进地址栏', cmp3.url);

    // 三列对比深链接
    await cdp.send('Page.navigate', { url: target.split('?')[0] + '?cmp=' + encodeURIComponent('四川省') + '&vs=' + encodeURIComponent('广东省') + '&vs2=' + encodeURIComponent('浙江省') });
    await cdp.waitFor('window.__DBG && document.querySelector("#cmp") && document.querySelector("#cmp").open', 20000);
    await sleep(500);
    const cmp3deep = await cdp.eval(`
      const n = document.querySelectorAll('#cmp .cmp-name').length;
      const names = [...document.querySelectorAll('#cmp .cmp-name')].map((e) => e.textContent).join('/');
      document.querySelector('#cmp').close();
      return { n, names };
    `);
    ok(cmp3deep.n === 3, '三列对比深链接没生效', cmp3deep);

    // 等值线读图说明：切「年降水」后要出现 800 mm / 400 mm 的解读
    const isoNote = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="climate"]').click();
      await new Promise((r) => setTimeout(r, 420));
      const b = document.querySelector('[data-iso="ppt"]');
      if (!b) return { err: 'no ppt chip' };
      b.click();
      await new Promise((r) => setTimeout(r, 420));
      const n = document.querySelector('#isoNote');
      const t = n ? n.textContent : '';
      const off = document.querySelector('[data-iso=""]'); if (off) off.click();
      return { has: !!n, txt: t.slice(0, 80), ok: /800 mm/.test(t) && /400 mm/.test(t) };
    `);
    ok(isoNote.has && isoNote.ok, '年降水没有读图说明', isoNote);

    // 深链接
    await cdp.send('Page.navigate', { url: target.split('?')[0] + '?theme=day&tab=climate&p=' + encodeURIComponent('四川省') });
    await cdp.waitFor('window.__DBG && window.__DBG.state.selected', 20000);
    await sleep(500);
    const deep = await cdp.eval(`return { tab: window.__DBG.state.tab, theme: window.__DBG.state.theme, sel: window.__DBG.state.selected };`);
    ok(deep.tab === 'climate', '深链接 tab 没生效', deep);
    ok(deep.theme === 'day', '深链接 theme 没生效', deep);
    ok(deep.sel === '四川省', '深链接 p 没生效', deep);

    // 深链接：农业视图
    await cdp.send('Page.navigate', { url: target.split('?')[0] + '?tab=agri' });
    await cdp.waitFor('window.__DBG && window.__DBG.state.tab', 20000);
    await sleep(500);
    const agri = await cdp.eval(`return { tab: window.__DBG.state.tab, fill: window.__DBG.state.fill, crops: document.querySelectorAll('[data-crop]').length };`);
    ok(agri.tab === 'agri', '深链接 tab=agri 没生效', agri);
    ok(agri.crops >= 5, '农业视图缺少作物按钮', agri);

    // 深链接：人口变化着色
    await cdp.send('Page.navigate', { url: target.split('?')[0] + '?fill=popchg' });
    await cdp.waitFor('window.__DBG && window.__DBG.state.fill === "popchg"', 20000);
    await sleep(500);
    const popDeep = await cdp.eval(`
      return { fill: __DBG.state.fill, on: (document.querySelector('[data-fill="popchg"]') || {}).className || '',
        h2: (document.querySelector('#panel h2') || {}).textContent || '',
        legend: document.querySelectorAll('#legend .legend-row').length };
    `);
    ok(popDeep.fill === 'popchg' && /is-on/.test(popDeep.on), '深链接 fill=popchg 没生效', popDeep);
    ok(/人往哪里走/.test(popDeep.h2) && popDeep.legend === 6, '深链接人口变化的面板或图例不对', popDeep);

    // 图例可点击：点一行高亮该分区，再点取消
    await cdp.send('Page.navigate', { url: target.split('?')[0] });
    await cdp.waitFor('window.__DBG && window.__DBG.DEBUG.labels.length > 0', 20000);
    await sleep(700);
    const lg = await cdp.eval(`
      const row = document.querySelector('#legend .legend-row[data-hi]');
      const before = document.querySelectorAll('#legend .legend-row[data-hi]').length;
      row.click();
      await new Promise((r) => setTimeout(r, 320));
      const hi = window.__DBG.state.hi;
      const off = document.querySelectorAll('#legend .legend-row.is-off').length;
      document.querySelector('#legend .legend-row[data-hi="' + row.dataset.hi + '"]').click();
      await new Promise((r) => setTimeout(r, 260));
      return { before, hi, off, after: window.__DBG.state.hi, offAfter: document.querySelectorAll('#legend .legend-row.is-off').length };
    `);
    ok(lg.before >= 5, '图例没有可点击的条目', lg);
    ok(lg.hi && lg.off === lg.before - 1, '点击图例没有高亮对应分区', lg);
    ok(lg.after === null && lg.offAfter === 0, '再次点击图例没有取消高亮', lg);

    // 剖面悬停 → 地图竖线
    const mk = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="landform"]').click();
      await new Promise((r) => setTimeout(r, 800));
      const c = document.querySelector('#profile').getBoundingClientRect();
      const cv = document.querySelector('#profile');
      cv.dispatchEvent(new PointerEvent('pointermove', { clientX: c.left + c.width * 0.45, clientY: c.top + c.height * 0.5, bubbles: true, pointerId: 1, pointerType: 'mouse' }));
      await new Promise((r) => setTimeout(r, 320));
      return { lon: window.__DBG.state.profileLon, dock: document.querySelector('#dockTitle').textContent };
    `);
    ok(typeof mk.lon === 'number' && /°E/.test(mk.dock), '剖面悬停没有联动地图', mk);

    // 导出 PNG
    const ex = await cdp.eval(`
      document.querySelector('#exportPng').click();
      for (let i = 0; i < 50 && !window.__DBG.lastExport; i++) await new Promise((r) => setTimeout(r, 100));
      return window.__DBG.lastExport || null;
    `);
    ok(ex && ex.w === 1600 && ex.bytes > 50000, '导出 PNG 失败', ex);

    // 交通视图
    await cdp.send('Page.navigate', { url: target.split('?')[0] });
    await cdp.waitFor('window.__DBG && window.__DBG.DEBUG.labels.length > 0', 20000);
    await sleep(700);
    const tp = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="transport"]').click();
      await new Promise((r) => setTimeout(r, 900));
      const rail = document.querySelectorAll('[data-rail]');
      rail[0].click();
      await new Promise((r) => setTimeout(r, 400));
      const ov = window.__DBG.overlaps();
      return {
        tab: window.__DBG.state.tab,
        h2: (document.querySelector('#panel h2') || {}).textContent || '',
        rail: rail.length,
        port: document.querySelectorAll('[data-port]').length,
        legend: document.querySelectorAll('#legend .legend-row').length,
        sel: window.__DBG.state.selectedInfra,
        note: [...document.querySelectorAll('#panel .note-box')].map((x) => x.textContent).join(' '),
        ov: ov.n, labels: window.__DBG.DEBUG.labels.length,
        ovX: document.documentElement.scrollWidth - window.innerWidth
      };
    `);
    ok(tp.tab === 'transport' && /铁路与港口/.test(tp.h2), '交通视图没切换成功', tp);
    ok(tp.rail >= 14 && tp.port >= 10, '交通图层数量不对', tp);
    ok(tp.legend >= 4, '交通图例条目太少', tp);
    ok(tp.sel && tp.sel.kind === 'rail' && /经过/.test(tp.note), '点铁路没有出详情', tp);
    ok(tp.ov === 0 && tp.labels > 30 && tp.ovX === 0, '交通视图标签或布局有问题', tp);

    // 高铁里程时间轴：曲线、年份滑块、以及「早年线路还没通车」的淡出效果
    const tl = await cdp.eval(`
      const box = document.querySelector('#railTime');
      const rd0 = box ? box.querySelector('.rt-read').textContent : '';
      const dots = document.querySelectorAll('.rt-dot').length;
      const sl = box ? box.querySelector('.rt-slider') : null;
      if (!sl) return { ok: false, dots: dots };
      const maxV = +sl.max;
      sl.value = maxV; sl.oninput();
      const ryMax = window.__DBG.state.railYear;
      sl.value = 0; sl.oninput();
      return { ok: true, dots: dots, maxV: maxV, ryMax: ryMax,
               ry0: window.__DBG.state.railYear, read0: rd0, pct: sl.style.getPropertyValue('--rt-p') };
    `);
    ok(tl.ok && tl.dots >= 8, '高铁里程时间轴没有画出来', tl);
    ok(tl.read0 && /万公里/.test(tl.read0), '高铁里程时间轴读数不对', tl.read0);
    const early = await cdp.eval(`
      return (async () => {
        const sl = document.querySelector('#railTime .rt-slider');
        sl.value = 0; sl.oninput();
        await new Promise((r) => setTimeout(r, 850));
        const c = document.getElementById('map'), x = c.getContext('2d');
        const d = x.getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i] > 190 && d[i + 1] > 140 && d[i + 1] < 205 && d[i + 2] < 130) n++;
        }
        sl.value = sl.max; sl.oninput();
        await new Promise((r) => setTimeout(r, 850));
        const d2 = x.getImageData(0, 0, c.width, c.height).data;
        let m = 0;
        for (let i = 0; i < d2.length; i += 4) {
          if (d2[i] > 190 && d2[i + 1] > 140 && d2[i + 1] < 205 && d2[i + 2] < 130) m++;
        }
        return { early: n, late: m, ry0: 0, ryMax: window.__DBG.state.railYear,
                 readMax: document.querySelector('#railTime .rt-read').textContent };
      })()
    `);
    ok(early.late > early.early + 800, '时间轴没有改变地图上的高铁线（早年应该更淡）', early);
    ok(early.ryMax !== 0, '时间轴滑块没有写回 state', early);

    // 能源视图
    const en = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="energy"]').click();
      await new Promise((r) => setTimeout(r, 900));
      const before = document.querySelectorAll('[data-base]').length;
      const cb = document.querySelector('[data-etype="coal"]');
      cb.click();
      await new Promise((r) => setTimeout(r, 450));
      return {
        tab: window.__DBG.state.tab,
        h2: (document.querySelector('#panel h2') || {}).textContent || '',
        base: before,
        routes: document.querySelectorAll('[data-route]').length,
        coal: document.querySelectorAll('[data-base]').length,
        hi: window.__DBG.state.hi,
        off: document.querySelectorAll('#legend .legend-row.is-off').length,
        ov: window.__DBG.overlaps().n,
        ovX: document.documentElement.scrollWidth - window.innerWidth,
        lyrT: getComputedStyle(document.querySelector('.lyr-transport')).display,
        lyrE: getComputedStyle(document.querySelector('.lyr-energy')).display
      };
    `);
    ok(en.tab === 'energy' && /能源从哪里来/.test(en.h2), '能源视图没切换成功', en);
    ok(en.base >= 28 && en.routes >= 5, '能源图层数量不对', en);
    ok(en.coal > 0 && en.coal < en.base && en.hi && en.hi.key === 'coal', '能源类型筛选没生效', en);
    ok(en.off >= 5, '能源类型筛选没有把图例置灰', en);
    ok(en.ov === 0 && en.ovX === 0 && en.lyrT === 'none' && en.lyrE !== 'none', '能源视图布局或图层可见性不对', en);

    // 能源装机时间轴：柱子、读数、滑块写回状态、选中柱高亮
    const et = await cdp.eval(`
      document.querySelector('#tabs .tab[data-tab="energy"]').click();
      await new Promise((r) => setTimeout(r, 500));
      document.querySelectorAll('[data-etype]').forEach((b) => { if (b.dataset.etype === '') b.click(); });
      await new Promise((r) => setTimeout(r, 350));
      const box = document.querySelector('#energyTime');
      if (!box) return { ok: false };
      const bars = box.querySelectorAll('.et-bar').length;
      const read0 = box.querySelector('.rt-read').textContent;
      const sl = box.querySelector('.rt-slider');
      sl.value = 0; sl.oninput();
      await new Promise((r) => setTimeout(r, 450));
      const readEarly = box.querySelector('.rt-read').textContent;
      const ey0 = window.__DBG.state.energyYear;
      const on0 = box.querySelector('.et-bar[data-ey="0"]').getAttribute('opacity');
      const off4 = box.querySelector('.et-bar[data-ey="4"]').getAttribute('opacity');
      sl.value = sl.max; sl.oninput();
      return { ok: true, bars, read0, readEarly, ey0, on0, off4, eyLast: window.__DBG.state.energyYear };
    `);
    ok(et.ok && et.bars === 5, '能源装机时间轴没有画出来', et);
    ok(/亿千瓦/.test(et.read0) && /非化石/.test(et.read0) && /风光/.test(et.read0), '能源装机时间轴读数不完整', et.read0);
    ok(et.ey0 === 0 && /2010 年底/.test(et.readEarly), '能源时间轴滑块没有写回状态或读数没更新', et);
    ok(parseFloat(et.on0) === 1 && parseFloat(et.off4) < 1, '能源时间轴选中柱没有高亮', et);

    // 深链接：?tab=energy&ey=2010 应直接停在 2010 年
    await cdp.send('Page.navigate', { url: target.split('?')[0] + '?tab=energy&ey=2010' });
    await cdp.waitFor('window.__DBG && window.__DBG.state.tab === "energy"', 20000);
    await sleep(600);
    const eyDeep = await cdp.eval(`
      const box = document.querySelector('#energyTime');
      return { ey: window.__DBG.state.energyYear, read: box ? box.querySelector('.rt-read').textContent : '' };
    `);
    ok(eyDeep.ey === 0 && /2010 年底/.test(eyDeep.read), '深链接 ey 没生效', eyDeep);

    // 导览：六步，第五步切到人口着色
    const tour = await cdp.eval(`
      document.querySelector('#tourBtn').click();
      await new Promise((r) => setTimeout(r, 350));
      const total = document.querySelectorAll('.tour-dots i').length;
      const first = (document.querySelector('.tour h4') || {}).textContent || '';
      for (let i = 0; i < 4; i++) {
        const n = document.querySelector('.tour [data-act="next"]');
        if (n) n.click();
        await new Promise((r) => setTimeout(r, 500));
      }
      const title5 = (document.querySelector('.tour h4') || {}).textContent || '';
      const fill = __DBG.state.fill;
      const sk = document.querySelector('.tour [data-act="skip"]');
      if (sk) sk.click();
      await new Promise((r) => setTimeout(r, 250));
      return { total, first, title5, fill, on: document.querySelector('.tour').classList.contains('is-on') };
    `);
    ok(tour.total === 6, '导览不是六步', tour);
    ok(/人往哪里走/.test(tour.title5) && tour.fill === 'popchg', '导览第五步没有切到人口着色', tour);
    ok(tour.on === false, '跳过导览后提示没有关闭', tour);

    // 响应式：1280 / 1024 两档不横向溢出，标签不重叠
    const widths = [];
    for (const w of [1280, 1024]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(800);
      const o = await cdp.eval(`return { ovX: document.documentElement.scrollWidth - window.innerWidth, ov: __DBG.overlaps().n, tabs: document.querySelectorAll('#tabs .tab').length }`);
      widths.push({ w, ...o });
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await sleep(400);
    for (const r of widths) {
      ok(r.ovX <= 1, `${r.w}px 下出现横向溢出 ${r.ovX}px`, r);
      ok(r.ov === 0, `${r.w}px 下标签重叠 ${r.ov} 处`, r);
      ok(r.tabs === 9, `${r.w}px 下视图标签数量不对`, r);
    }

    ok(cdp.errors.length === 0, '控制台有报错', cdp.errors.slice(0, 3));
  } catch (e) {
    fails.push(e.message);
  } finally {
    try { chrome.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
  }

  if (fails.length) {
    console.error(`✗ 冒烟测试失败（${fails.length} 项）`);
    for (const f of fails) console.error('  - ' + f);
    process.exit(1);
  }
  console.log('✓ 冒烟测试通过：画布/标签/九视图/交通/能源/高铁与装机时间轴/点击/拼音搜索/扩展搜索/城市图层/鼠标读数/错题本/成绩/晕渲/轮廓/示意图/等温线/等降水线/气泡/三列对比/人口变化/复制链接/纵剖面/动画/主题/深链接/口径');
})();
