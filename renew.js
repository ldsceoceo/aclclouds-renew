#!/usr/bin/env node

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const net = require('net');
const { chromium } = require('playwright');

const env = (k, d = '') => (process.env[k] === undefined ? d : String(process.env[k])).trim() || d;
const bool = (k, d = false) => {
  const v = env(k).toLowerCase();
  if (!v) return d;
  return ['1', 'true', 'yes', 'y', 'on'].includes(v);
};
const num = (k, d) => {
  const v = parseFloat(env(k));
  return Number.isFinite(v) ? v : d;
};

const CFG = {
  loginUrl: env('LOGIN_URL', 'https://aclclouds.com/auth/login'),
  serverBase: env('SERVER_BASE', 'https://aclclouds.com/server/'),
  email: env('ACL_EMAIL'),
  password: env('ACL_PASSWORD'),
  cookieValue: env('COOKIE_VALUE'),
  ghToken: env('GH_TOKEN'),
  autoUpdateState: bool('AUTO_UPDATE_STATE', false),
  repo: env('GITHUB_REPOSITORY'),
  tgToken: env('TG_BOT_TOKEN'),
  tgChatId: env('TG_CHAT_ID'),
  // 代理地址：显式 PROXY_URL 优先，否则取 sing-box 脚本写入的 IS_PROXY/PROXY_SERVER
  proxyUrl: env('PROXY_URL') || (env('IS_PROXY').toLowerCase() === 'true' ? env('PROXY_SERVER') : ''),
  headless: bool('HEADLESS', true),
  dryRun: bool('DRY_RUN', false),
  verbose: bool('VERBOSE', false),
  timezone: env('TIMEZONE', 'Asia/Shanghai'),
  locale: env('LOCALE', 'fr-FR'),
  channel: env('BROWSER_CHANNEL'),
  navTimeout: num('NAV_TIMEOUT', 90000),
  shotDir: env('SHOT_DIR', 'screenshots'),
  ua: env('USER_AGENT',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'),
};

/* ============================== 小工具 ============================== */

/** 北京时间（UTC+8，YYYY-MM-DD HH:mm:ss，不依赖 runner 时区；日志与 TG 统一使用） */
const bjTime = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
const log = (...a) => console.log(`[${bjTime()}]`, ...a);
const dbg = (...a) => { if (CFG.verbose) console.log(`[${bjTime()}]`, ...a); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 当前出口 IP（直连裸请求；失败返回'获取失败'，不阻塞主流程） */
function getCurrentIp(ms = 15000) {
  return new Promise((resolve) => {
    const req = https.get('https://api.ip.sb/ip', { timeout: ms }, (r) => {
      let buf = '';
      r.on('data', (c) => (buf += c));
      r.on('end', () => resolve(r.statusCode === 200 ? buf.trim() : '获取失败'));
    });
    req.on('error', () => resolve('获取失败'));
    req.on('timeout', () => { req.destroy(); resolve('获取失败'); });
  });
}

/** 解析目标服务器列表：完整 URL 或裸 ID */
function parseTargets() {
  const raw = [env('SERVER_PAGE_URL'), env('SERVER_ID')].filter(Boolean).join('\n');
  const out = [];
  for (const line of raw.split(/[\r\n,;]+/)) {
    const t = line.trim();
    if (!t) continue;
    if (/^https?:\/\//i.test(t)) out.push(t);
    else if (/^[0-9a-zA-Z_-]{4,}$/.test(t)) out.push(CFG.serverBase + t);
  }
  return [...new Set(out)];
}

function serverIdOf(url) {
  const m = String(url).match(/server\/([0-9a-zA-Z-]+)/);
  return m ? m[1] : (String(url).split('/').pop() || 'unknown');
}

/** TCP 探测 host:port 是否可连（sing-box 存活校验），不通自动直连 */
function tcpProbe(host, port, ms = 5000) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const fin = (ok) => { if (!done) { done = true; s.destroy(); resolve(ok); } };
    s.setTimeout(ms);
    s.once('connect', () => fin(true));
    s.once('timeout', () => fin(false));
    s.once('error', () => fin(false));
    s.connect(port, host);
  });
}

function parseProxyHostPort(p) {
  try {
    const u = new URL(p);
    if (!u.hostname || !u.port) return null;
    return { host: u.hostname, port: Number(u.port) };
  } catch { return null; }
}

/** page.goto 带重试：ERR_CONNECTION_RESET 等网络抖动退避重试 */
async function gotoRetry(page, url, opts = {}, retries = 3) {
  let last;
  for (let i = 1; i <= retries; i++) {
    try { return await page.goto(url, opts); } catch (e) {
      last = e;
      log(`⚠️ 导航失败(${i}/${retries}): ${String(e.message).split('\n')[0].slice(0, 120)}`);
      if (i < retries) await sleep(3000 * i);
    }
  }
  throw last;
}

/** 邮箱脱敏（佬王 HidenCloud 风格：保留前后2位） */
function maskEmail() {
  const e = CFG.email || '';
  if (e.includes('@')) {
    const [name, domain] = e.split('@', 2);
    return name.length > 4 ? `${name.slice(0, 2)}****${name.slice(-2)}@${domain}` : `${name}@${domain}`;
  }
  return e ? `${e.slice(0, 2)}****` : 'COOKIE_VALUE登录';
}

/** 服务器 ID 脱敏（保留前 8 位） */
function maskServerId(id) {
  const s = String(id || '');
  return s.length > 8 ? `${s.slice(0, 8)}****` : `${s}****`;
}

/** ISO 时间 → 北京时间「YYYY年MM月DD日」 */
function fmtCnDate(input) {
  if (!input) return '';
  const t = typeof input === 'number' ? input : Date.parse(input);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}年${String(d.getUTCMonth() + 1).padStart(2, '0')}月${String(d.getUTCDate()).padStart(2, '0')}日`;
}

/** 原生 https 发 TG 通知（佬王风格：parse_mode HTML，直发无降级） */
function sendTelegram(text) {
  return new Promise((resolve) => {
    if (!CFG.tgToken || !CFG.tgChatId) {
      log('⚠️ 未配置 TG_BOT_TOKEN / TG_CHAT_ID，跳过通知');
      return resolve(false);
    }
    const data = JSON.stringify({ chat_id: CFG.tgChatId, text, parse_mode: 'HTML' });
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${CFG.tgToken}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 15000,
    }, (r) => {
      let buf = '';
      r.on('data', (c) => (buf += c));
      r.on('end', () => {
        try {
          const j = JSON.parse(buf);
          log(j.ok ? '📢 TG 通知已送达' : `⚠️ TG 通知失败: ${(j.description || buf).slice(0, 120)}`);
          resolve(!!j.ok);
        } catch { log('⚠️ TG 响应解析失败'); resolve(false); }
      });
    });
    req.on('error', (e) => { log(`⚠️ TG 发送异常: ${e.message}`); resolve(false); });
    req.on('timeout', () => { req.destroy(new Error('timeout')); resolve(false); });
    req.write(data);
    req.end();
  });
}

async function safeShot(page, name) {
  try {
    if (!fs.existsSync(CFG.shotDir)) fs.mkdirSync(CFG.shotDir, { recursive: true });
    const file = path.join(CFG.shotDir, name.endsWith('.png') ? name : `${name}.png`);
    await page.screenshot({ path: file, fullPage: false, timeout: 8000 });
    dbg(`📸 截图: ${file}`);
    return file;
  } catch (e) {
    dbg(`⚠️ 截图跳过: ${e.message}`);
    return null;
  }
}

/* ============================== 登录态 ============================== */

/** 由 COOKIE_VALUE 构建 Playwright storageState（remember_web cookie，自动补全其余会话 cookie） */
function buildAuthState() {
  if (!CFG.cookieValue) return null;
  dbg(`🍪 使用 COOKIE_VALUE（${CFG.cookieValue.length}字）注入 remember_web 登录态`);
  return {
    cookies: [{
      name: 'remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d',
      value: CFG.cookieValue,
      domain: 'aclclouds.com',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    }, {
      name: 'acl_consent',
      value: JSON.stringify({ necessary: true, analytics: true, ads: true }),
      domain: 'aclclouds.com',
      path: '/',
      expires: Math.floor(Date.now() / 1000) + 365 * 24 * 3600,
      httpOnly: false,
      secure: false,
      sameSite: 'Lax',
    }],
    origins: [],
  };
}

/* ============================== API 预检 ============================== */

const REMEMBER_COOKIE = 'remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d';

/** 原生 https GET，返回状态码/set-cookie（用于预热会话，不开浏览器） */
function httpsGetRaw(url, headers, ms = 20000) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers, timeout: ms }, (r) => {
      let buf = '';
      r.on('data', (c) => (buf += c));
      r.on('end', () => resolve({ statusCode: r.statusCode, headers: r.headers, body: buf }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.end();
  });
}

/** 把 Set-Cookie 头解析成 name->value */
function cookieMapFromSetCookie(setCookie) {
  const map = {};
  for (const line of (Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []))) {
    const pair = String(line).split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) map[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return map;
}

/** 原生 https GET JSON（带会话/XSRF cookie；不开浏览器） */
function httpsGetJson(pathname, cookieHeader, ms = 20000) {
  const headers = {
    'User-Agent': CFG.ua,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'fr-FR,fr;q=0.9',
    'X-Requested-With': 'XMLHttpRequest',
  };
  headers.Cookie = cookieHeader || `${REMEMBER_COOKIE}=${CFG.cookieValue}`;
  const m = /(?:^|;\s*)XSRF-TOKEN=([^;]+)/.exec(cookieHeader || '');
  if (m) {
    try { headers['X-XSRF-TOKEN'] = decodeURIComponent(m[1]); } catch { headers['X-XSRF-TOKEN'] = m[1]; }
  }
  return new Promise((resolve) => {
    const req = https.request({ hostname: 'aclclouds.com', path: pathname, method: 'GET', headers, timeout: ms }, (r) => {
      let buf = '';
      r.on('data', (c) => (buf += c));
      r.on('end', () => {
        if (r.statusCode !== 200) return resolve({ ok: false, reason: `HTTP ${r.statusCode}` });
        try { resolve({ ok: true, json: JSON.parse(buf) }); }
        catch { resolve({ ok: false, reason: 'JSON 解析失败' }); }
      });
    });
    req.on('error', (e) => resolve({ ok: false, reason: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, reason: 'timeout' }); });
    req.end();
  });
}

/**
 * 预检是否进入续期窗口：GET /api/client/hosting/apps/<id>
 * 返回 renews_at（到期）+ plan.renew_window_days（窗口天数，如 2）。
 * 剩余时间 <= 窗口天数 视为可续；预检失败则返回 ok:false，由调用方降级走浏览器。
 */
async function apiRenewProbe(id) {
  if (!CFG.cookieValue) return { ok: false, reason: '无 COOKIE_VALUE' };
  let cookieHeader = `${REMEMBER_COOKIE}=${CFG.cookieValue}`;
  try {
    const warm = await httpsGetRaw('https://aclclouds.com/dashboard', {
      'User-Agent': CFG.ua,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'fr-FR,fr;q=0.9',
      Cookie: cookieHeader,
    });
    if (warm && warm.headers) {
      const c = cookieMapFromSetCookie(warm.headers['set-cookie']);
      const parts = [`${REMEMBER_COOKIE}=${CFG.cookieValue}`];
      if (c['__Host-aclclouds_session']) parts.push(`__Host-aclclouds_session=${c['__Host-aclclouds_session']}`);
      if (c['XSRF-TOKEN']) parts.push(`XSRF-TOKEN=${c['XSRF-TOKEN']}`);
      cookieHeader = parts.join('; ');
    }
  } catch { /* warm-up failed, fall back to remember_web only */ }
  const r = await httpsGetJson(`/api/client/hosting/apps/${encodeURIComponent(id)}`, cookieHeader);
  if (!r.ok) return r;
  const a = (r.json && (r.json.attributes || (r.json.data && r.json.data.attributes))) || r.json || {};
  const renewsAt = a.renews_at || a.expires_at || '';
  const plan = a.plan || {};
  const winDays = Number(plan.renew_window_days);
  const renewDays = Number(plan.renew_days);
  const windowMs = (Number.isFinite(winDays) && winDays > 0 ? winDays : 2) * 86400e3;
  const t = Date.parse(renewsAt);
  if (!renewsAt || !Number.isFinite(t)) return { ok: false, reason: '无 renews_at' };
  const cycle = Number.isFinite(renewDays) && renewDays > 0 ? renewDays : 4;
  if (a.suspended === true) return { ok: true, due: false, expiresAt: renewsAt, renewDays: cycle, reason: '已暂停' };
  return { ok: true, due: t - Date.now() <= windowMs, expiresAt: renewsAt, renewDays: cycle };
}

/* ============================== 浏览器续期 ============================== */

/** 是否已登录：页面出现服务器关键文案 */
async function isLoggedIn(page) {
  try {
    const txt = await page.evaluate(() => (document.body.innerText || '').slice(0, 2000)).catch(() => '');
    return /Time remaining|Temps restant|Free plan|Offre gratuite|Console|Dashboard|Mon bot/i.test(txt);
  } catch { return false; }
}

/** Dismiss the cookie-consent banner so it cannot be mistaken for the renew confirm dialog. */
async function dismissCookieConsent(page) {
  const labels = ['Accept all', 'Accept All', 'Tout accepter', 'Accepter tout', 'Reject all', 'Reject All', 'Tout refuser', 'Refuser tout', '接受全部', '全部接受', '拒绝全部'];
  for (const t of labels) {
    try {
      const el = page.getByRole('button', { name: new RegExp(`^${t}$`, 'i') }).first();
      if (await el.isVisible({ timeout: 700 }).catch(() => false)) {
        await el.click({ timeout: 4000 });
        dbg(`🍪 已关闭 Cookie 弹窗: [${t}]`);
        await sleep(600);
        return true;
      }
    } catch { /* next */ }
  }
  return clickByText(page, labels, { timeout: 800 }).catch(() => false);
}

/** Read expiry info. New UI: div.srv-hp-row--expiry / section.hp-renew-banner. */
async function readExpiry(page) {
  const txt = await page.evaluate(() => {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const selectors = [
      'div.srv-hp-row--expiry', '[class*="srv-hp-row--expiry"]',
      'section.hp-renew-banner', '[data-renewal-banner="true"]',
      '.srv-expiry-text', '.srv-expiry', '[class*="expiry"]', '[class*="expiration"]',
    ];
    for (const s of selectors) {
      let els = [];
      try { els = Array.from(document.querySelectorAll(s)); } catch { els = []; }
      for (const el of els) {
        const t = clean(el.innerText);
        if (!t) continue;
        const rel = t.match(/(?:Time remaining|Temps restant|剩余时间)[^\n]{0,40}/i);
        if (rel) return clean(rel[0]).slice(0, 100);
        const near = t.match(/\d+\s*[a-zà-ÿ]?\s*\d+\s*[a-zà-ÿ]?/i);
        if (near) return clean(near[0]).slice(0, 40);
        return t.slice(0, 100);
      }
    }
    const body = document.body.innerText || '';
    const m = body.match(/(?:Time remaining|Temps restant|剩余时间)[^\n]{0,40}/i);
    if (m) return clean(m[0]);
    const fallback = body.match(/\d+\s*[a-zà-ÿ]?\s*\d+\s*[a-zà-ÿ]?/i);
    return fallback ? clean(fallback[0]).slice(0, 40) : '';
  }).catch(() => '');
  return txt || '?';
}

/** 文本候选点击 */
async function clickByText(scope, texts, opts = {}) {
  for (const t of texts) {
    try {
      const el = scope.locator(`button:has-text("${t}"), a:has-text("${t}"), [role="button"]:has-text("${t}")`).first();
      if (await el.isVisible({ timeout: opts.timeout || 1500 })) {
        await el.click({ timeout: 5000 });
        dbg(`👆 已点击: [${t}]`);
        return true;
      }
    } catch { /* next */ }
  }
  return false;
}

async function dumpState(context) {
  try {
    if (!fs.existsSync(CFG.shotDir)) fs.mkdirSync(CFG.shotDir, { recursive: true });
    const file = path.join(CFG.shotDir, 'storage-state.json');
    const st = await context.storageState({ path: file });
    const s = JSON.stringify(st);
    dbg(`💾 登录态已导出 ${file} (${s.length} bytes)`);
    return s;
  } catch (e) {
    dbg(`⚠️ 导出登录态失败: ${e.message}`);
    return null;
  }
}

/** 从 storageState JSON 中提取 remember_web 的当前值 */
function rememberWebFromState(stateStr) {
  try {
    const st = typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr;
    const c = (st.cookies || []).find((x) => x && x.name === REMEMBER_COOKIE && x.value);
    return c ? c.value : null;
  } catch { return null; }
}

/** 用 gh CLI 把最新 remember_web 回写到 Secret COOKIE_VALUE（gh 自带 sealed-box 加密） */
async function updateGithubSecret(name, value) {
  if (!CFG.ghToken || !CFG.repo) { log('ℹ️ 未提供 GH_TOKEN/GITHUB_REPOSITORY，跳过回写 Secret'); return false; }
  const [owner, repo] = CFG.repo.split('/');
  try {
    const { execFile } = require('child_process');
    await new Promise((resolve, reject) => {
      execFile('gh', ['secret', 'set', name, '--body', value, '--repo', `${owner}/${repo}`],
        { env: { ...process.env, GH_TOKEN: CFG.ghToken }, timeout: 60000 },
        (err, so, se) => (err ? reject(new Error(se || err.message)) : resolve(so)));
    });
    dbg(`✅ 已回写 Secret: ${name}`);
    return true;
  } catch (e) {
    log(`⚠️ gh CLI 回写失败: ${String(e.message).slice(0, 200)}`);
    return false;
  }
}

async function renewOneServer(context, url, idx, total, probe) {
  const page = await context.newPage();
  const id = serverIdOf(url);
  const result = {
    idx, total, url, id, status: 'FAIL', before: null, after: null, note: '',
    beforeDate: '', afterDate: '', beforeIso: probe && probe.ok ? probe.expiresAt : '',
  };
  const shots = [];
  let modalBuf = null;
  const shot = async (name) => { const f = await safeShot(page, name); if (f) shots.push(f); return f; };
  const flushModal = () => {
    if (!modalBuf) return;
    try {
      if (!fs.existsSync(CFG.shotDir)) fs.mkdirSync(CFG.shotDir, { recursive: true });
      const f = path.join(CFG.shotDir, `server-${idx}-modal.png`);
      fs.writeFileSync(f, modalBuf);
      shots.push(f);
    } catch { /* ignore */ }
    modalBuf = null;
  };
  const t0 = Date.now();
  log(`\n──────── 服务器 [${idx}/${total}] ${id} ────────`);

  try {
    await gotoRetry(page, url, { waitUntil: 'domcontentloaded', timeout: CFG.navTimeout });
    await sleep(2500);

    if (!(await isLoggedIn(page))) {
      result.note = '未登录/被重定向';
      await shot(`server-${idx}-nologin.png`);
      return result;
    }

    await dismissCookieConsent(page);
    try {
      await page.locator('div.srv-hp-row--expiry, section.hp-renew-banner, section.srv-hp-card').first().waitFor({ state: 'visible', timeout: 10000 });
    } catch { /* older layout */ }

    // 从页面读到期时间（多语言：en "Time remaining" / fr "Temps restant"）
    result.before = await readExpiry(page);
    result.beforeDate = result.beforeDate || fmtCnDate(result.beforeIso);
    log(`⏱️ 续期前到期: ${result.beforeDate || result.before}`);

    if (CFG.dryRun) { result.status = 'PENDING'; result.note = 'DRY_RUN 演练，未点击'; return result; }
    // 找续期按钮（泛匹配；录制时 can_renew=false 故无精确选择器）
    const btn = page.locator('button, a, [role="button"]')
      .filter({ hasText: /renew|renouvel/i }).first();
    let hasBtn = false;
    try {
      await btn.waitFor({ state: 'visible', timeout: 8000 });
      const label = (await btn.innerText().catch(() => 'Renew')).replace(/\s+/g, ' ').trim().slice(0, 60);
      dbg(`🔘 续期按钮: [${label}]`);
      await btn.click({ timeout: 8000 });
    } catch {
      hasBtn = await clickByText(page, ['Renew', 'Renew Server', 'Renew now', 'Renouveler', 'Renouveler le serveur'], { timeout: 1500 });
      if (!hasBtn) {
        // 页面明示到期前2天才可续 → 未到续期窗口，属正常状态
        const bodyTxt = await page.evaluate(() => document.body.innerText.slice(0, 3000)).catch(() => '');
        if (/renewal[^.\n]{0,40}available|renouvellement[^.\n]{0,60}disponible/i.test(bodyTxt)) {
          result.status = 'PENDING';
          result.note = '未到续期时间';
          return result;
        }
        result.note = '未找到 Renew 按钮（可能改版，需补录）';
        await shot(`server-${idx}-norenew.png`);
        result.status = 'NO_BUTTON';
        return result;
      }
    }
    await sleep(2000);

    // 确认弹窗：优先 srv-modal / role=dialog，排除 Cookie 同意框
    let modal = null;
    for (const sel of ['div.srv-modal', '[class*="srv-modal"]', '[role="dialog"]']) {
      const loc = page.locator(sel).last();
      try {
        await loc.waitFor({ state: 'visible', timeout: 4000 });
        const sig = `${(await loc.getAttribute('class').catch(() => '')) || ''} ${(await loc.getAttribute('id').catch(() => '')) || ''}`;
        if (/cookie|consent|gdpr/i.test(sig)) continue;
        modal = loc;
        break;
      } catch { /* next */ }
    }
    let capClicked = false;
    if (modal) {
      try {
        dbg('🪟 已探测到确认弹窗');
        await dismissCookieConsent(page);
        let btns = [];
        try {
          btns = await modal.locator('button, a, [role="button"], input[type="submit"]').all();
        } catch { /* ignore */ }
        const labels = [];
        for (const b of btns) {
          try {
            if (await b.isVisible({ timeout: 500 })) {
              const t = ((await b.innerText().catch(() => '')) || (await b.getAttribute('value').catch(() => '')) || '').replace(/\s+/g, ' ').trim().slice(0, 60);
              if (t && !/cookie|consent|accept all|reject all|accepter|refuser/i.test(t)) labels.push(t);
            }
          } catch { /* ignore */ }
        }
        // cap-widget 是自定义元素，不在上面的 button/a 选择器里，单独枚举
        try {
          const capCount = await modal.locator('cap-widget, .auth-cap-widget').count();
          if (capCount) labels.push("Verify you're human", 'Cap');
        } catch { /* ignore */ }
        dbg(`📝 弹窗按钮: ${labels.length ? JSON.stringify(labels) : '（空）'}`);
        modalBuf = await page.screenshot({ timeout: 8000 }).catch(() => null);
        // 优先点 cap-widget（录制选择器 div.auth-cap-widget > cap-widget）
        for (const c of [modal.locator('cap-widget').first(), page.locator('.auth-cap-widget cap-widget').first(), page.locator('cap-widget').first()]) {
          try {
            await c.waitFor({ state: 'visible', timeout: 3000 });
            await c.click({ timeout: 8000 });
            capClicked = true;
            dbg('👆 已点击 cap-widget，等待解算…');
            break;
          } catch { /* 换下一个候选 */ }
        }
        if (!capClicked) capClicked = await clickByText(modal, ["Verify you're human", 'Verify'], { timeout: 1500 });
        if (capClicked) {
          // Cap 解算约6s（录制 8.2s→13.8s），等 Solved 文案最多30s；等不到也继续
          try {
            await page.getByText("You're human", { exact: false }).first().waitFor({ state: 'visible', timeout: 30000 });
            dbg('✅ Cap 已解算 (You\'re human)');
          } catch { dbg('ℹ️ 未探测到 Solved 文案，继续'); }
        } else {
          const ok = await clickByText(modal, ['Renew', 'Confirm', 'Yes', 'Continue', 'Submit', 'OK', 'Renouveler', 'Confirmer', 'Oui', 'Continuer'], { timeout: 1200 });
          if (!ok) await clickByText(page.locator('body'), ['Confirm', 'Confirmer', 'Yes', 'Oui', 'Continue', 'Continuer', 'OK'], { timeout: 1000 }).catch(() => false);
        }
      } catch { dbg('ℹ️ 确认弹窗处理异常，继续'); }
    } else {
      // 新 UI 为点续期后直接生效，无需二次确认
      dbg('ℹ️ 无独立确认弹窗，继续复核');
    }

    // 读页面 alert 判结果
    const alert = await page.evaluate(() => {
      const el = document.querySelector('div.alert');
      return el ? (el.innerText || '').trim().slice(0, 200) : '';
    }).catch(() => '');
    if (alert) dbg(`📩 页面提示: ${alert}`);
    const low = alert.toLowerCase();

    // Cap 解算 + 前端自动重试 renew 需要时间，等页面提示出现或刷新页面读新到期时间
    await sleep(5000);
    // 刷新页面后重读到期信息
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: CFG.navTimeout });
      await sleep(2500);
    } catch { /* ignore */ }
    result.after = await readExpiry(page);
    log(`🔍 复核: ${result.beforeDate || result.before} ➔ ${result.after}`);

    const readOk = result.before !== '?' && result.after !== '?';
    if (/renewed|success|extended|renouvel|prolong/i.test(low) || (readOk && result.before !== result.after)) {
      result.status = 'SUCCESS';
      result.note = alert || '页面到期信息已更新';
      let afterIso = '';
      try {
        const p2 = await apiRenewProbe(id);
        if (p2.ok && p2.expiresAt) afterIso = p2.expiresAt;
      } catch { /* ignore */ }
      if (!afterIso && result.beforeIso) {
        const base = Date.parse(result.beforeIso);
        const days = (probe && probe.renewDays) || 4;
        if (Number.isFinite(base)) afterIso = new Date(base + days * 86400e3).toISOString();
      }
      result.afterDate = fmtCnDate(afterIso);
      log(`🎉 续期成功${result.afterDate ? `，新到期 ${result.afterDate}` : ''}`);
    } else if (/can't renew|unable|not yet|cooldown|too early|pas encore|impossible/i.test(low)) {
      result.status = 'PENDING';
      result.note = alert || '未到续期窗口';
      log(`⏳ ${result.note}`);
    } else if (!readOk) {
      // 到期信息完全读不到（DOM 或语言不匹配）→ 无法复核，不误报失败
      result.status = 'UNKNOWN';
      result.note = '已点击续期，但页面未读到到期信息，请人工确认';
      flushModal();
      await shot(`server-${idx}-verify.png`);
      log('❓ 已点击续期，未能确认（到期信息读取失败）');
    } else {
      result.status = 'FAIL';
      result.note = alert ? `点击完成但未确认: ${alert}` : '点击完成但页面到期信息未变化';
      flushModal();
      await shot(`server-${idx}-verify.png`);
      log('❌ 未能确认续期成功');
    }
  } catch (e) {
    result.note = (result.note || '') + ` 异常: ${String(e.message).slice(0, 120)}`;
    flushModal();
    await shot(`server-${idx}-error.png`);
    log(`❌ 处理异常: ${e.message}`);
  } finally {
    await page.close().catch(() => {});
    dbg(`⌛ 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
  if (result.status === 'SUCCESS') {
    for (const f of shots) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
    result.shots = [];
  } else {
    result.shots = shots;
  }
  return result;
}

/* ============================== 登录 ============================== */

/** 等待 cap-widget 解算（"You're human" 出现或 Solved 文案） */
async function waitCapSolved(page, timeout = 30000) {
  try {
    await page.getByText("You're human", { exact: false }).first().waitFor({ state: 'visible', timeout });
    dbg('✅ Cap 已解算 (You\'re human)');
    return true;
  } catch {
    dbg('ℹ️ 未探测到 Cap Solved 文案，继续');
    return false;
  }
}

/** 点击表单内 cap-widget，多次重试直到解算成功 */
async function clickFormCapWidget(page) {
  const selectors = [
    'div.auth-cap-widget > cap-widget',
    'form cap-widget',
    'div.auth-form-card cap-widget',
    'cap-widget',
  ];
  for (let round = 0; round < 4; round++) {
    for (const sel of selectors) {
      const cap = page.locator(sel).first();
      try {
        await cap.waitFor({ state: 'visible', timeout: 3000 });
        dbg(`👆 点击 cap-widget（${sel}）第 ${round + 1} 轮`);
        await cap.click({ timeout: 5000 });
        await waitCapSolved(page);
        return true;
      } catch { /* 换下一个选择器 */ }
    }
    dbg('⚠️ cap-widget 未解算，1s 后重试…');
    await sleep(1000);
  }
  return false;
}

/**
 * 账密登录（基于 AgentScribe session 751a24bb 抓包确认的登录表单结构）：
 *  登录页  https://aclclouds.com/auth/login
 *  用户名  #username        （type="text"，非 email）
 *  密码    #password
 *  Cap     div.auth-cap-widget > cap-widget（提交前必须解算，约 6s）
 *  提交    button.auth-submit-btn（"Se connecter"）
 *  成功    跳转 /dashboard
 * 流程：填账密 → 点 cap-widget → 等解算 → 点提交 → 验证跳转
 */
async function doLogin(page) {
  log('🔑 账密登录');
  await gotoRetry(page, CFG.loginUrl, { waitUntil: 'domcontentloaded', timeout: CFG.navTimeout });
  await sleep(2500);
  if (await isLoggedIn(page)) { dbg('✅ 已有有效登录态，跳过登录'); return true; }
  try {
    // 填写用户名（#username，type=text；兼容 form 内其他候选）
    const userInput = page.locator('#username, input[name="username"], input[type="email"]').first();
    // 填写密码（#password）
    const passInput = page.locator('#password, input[type="password"]').first();
    await userInput.waitFor({ state: 'visible', timeout: 20000 });
    dbg(`⌨️ 填写用户名…`);
    await userInput.fill(CFG.email);
    dbg(`⌨️ 填写密码…`);
    await passInput.fill(CFG.password);
    await sleep(500);

    // 提交前必须先解算 cap-widget（录制：0:08 点 cap → 0:14 点提交，约 6s 解算）
    dbg('🛡️ 处理表单内 cap-widget…');
    const capOk = await clickFormCapWidget(page);
    if (!capOk) dbg('⚠️ cap-widget 未确认解算，仍将尝试提交…');

    // 点提交按钮（button.auth-submit-btn；兼容泛文案）
    await sleep(1000);
    const submitBtn = page.locator('button.auth-submit-btn, button[type="submit"]').first();
    try {
      await submitBtn.waitFor({ state: 'visible', timeout: 10000 });
      dbg('🖱️ 点击提交按钮');
      await submitBtn.click({ timeout: 5000 });
    } catch {
      const ok = await clickByText(page, ['Se connecter', 'Sign in', 'Log in', 'Login', 'Continue'], { timeout: 3000 });
      if (!ok) {
        log('❌ 未找到提交按钮');
        await safeShot(page, 'login-no-submit.png');
        return false;
      }
    }

    // 提交后等跳转离开登录页（登录成功 → /dashboard）
    dbg('⏳ 等待登录跳转…');
    const navStart = Date.now();
    let navigated = false;
    while (Date.now() - navStart < 120000) {
      const url = page.url || '';
      if (!url.includes('/auth/login') && !url.includes('/login')) { navigated = true; break; }
      // 跳转后可能遇到 cap 拦截
      if (await isLoggedIn(page)) { navigated = true; break; }
      await sleep(1000);
    }
    if (!navigated) {
      log('❌ 提交后 120s 内未完成跳转，登录失败');
      await safeShot(page, 'login-timeout.png');
      return false;
    }
    // 最终验证
    await sleep(2000);
    const ok = await isLoggedIn(page);
    log(ok ? '✅ 登录成功' : '⚠️ 已跳转但未检测到 dashboard 文案');
    return ok;
  } catch (e) {
    log(`❌ 登录异常: ${String(e.message).slice(0, 150)}`);
    await safeShot(page, 'login-error.png');
    return false;
  }
}

/* ============================== 汇报 ============================== */

/** TG 报告（eooce 风格：标题 + 状态 + 账号 + 服务器 + 前后到期 + IP + 北京时间） */
async function reportResults(results, currentIp = '未知', skippedCount = 0) {
  results.sort((a, b) => a.idx - b.idx);
  const STATUS = { SUCCESS: '✅ 续期成功', NO_BUTTON: '❌ 未找到按钮', FAIL: '❌ 续期失败', PENDING: '⏳ 未到续期时间', UNKNOWN: '❓ 已点击待确认' };
  const ICON = { SUCCESS: '🟢', NO_BUTTON: '🟡', FAIL: '🔴', PENDING: '⏳', UNKNOWN: '❓' };
  const HIDE_DATE = new Set(['?', '-', '未读取到', '', null, undefined]);
  const showBefore = (r) => r.beforeDate || (HIDE_DATE.has(r.before) ? '未知' : r.before);
  const showAfter = (r) => r.afterDate || (HIDE_DATE.has(r.after) ? '未知' : r.after);
  const summary = () => {
    console.log('\n================ 汇总 ================');
    results.forEach((r) => console.log(`${ICON[r.status] || '•'} [${r.idx}/${r.total}] ${r.id} ${showBefore(r)} ➔ ${showAfter(r)} ${r.note}`));
  };
  if (!results.some((r) => r.status !== 'PENDING')) {
    summary();
    log(`⏳ 全部 ${results.length} 个服务器均未到续期时间，不发送 TG 通知`);
    process.exitCode = 0;
    return;
  }
  const lines = ['🎰 ACLClouds 续期报告', ''];
  for (const r of results) {
    lines.push(STATUS[r.status] || r.status);
    lines.push(`📧 账号: ${maskEmail()}`);
    lines.push(`🖥 服务器: ${maskServerId(r.id)}`);
    if (r.status !== 'PENDING') {
      lines.push(`📅 续期前到期：${showBefore(r)}`);
      lines.push(`📅 续期后到期：${showAfter(r)}`);
    } else {
      lines.push(`📅 当前到期：${showBefore(r)}`);
    }
    if ((r.status === 'FAIL' || r.status === 'NO_BUTTON' || r.status === 'UNKNOWN') && r.note) lines.push(`📝 ${String(r.note).slice(0, 120)}`);
    lines.push('');
  }
  if (skippedCount > 0) lines.push(`⏭️ 未到续期窗口跳过：${skippedCount} 个`);
  lines.push(`🌐 续期使用IP: ${currentIp}`);
  lines.push(`🕒 续期时间：${bjTime()}`);
  await sendTelegram(lines.join('\n'));
  summary();
  // 失败只走 TG 通知感知，工作流一律绿色（exit 0），避免红灯打扰
  process.exitCode = 0;
}

/* ============================== 主流程 ============================== */

(async () => {
  const targets = parseTargets();
  if (!targets.length) {
    console.error('❌ 未配置 SERVER_PAGE_URL（或 SERVER_ID），脚本终止');
    process.exit(1);
  }
  const state = buildAuthState();
  if (!state && (!CFG.email || !CFG.password)) {
    console.error('❌ 需至少提供 COOKIE_VALUE，或 ACL_EMAIL + ACL_PASSWORD');
    process.exit(1);
  }

  log(`🚀 ACLClouds 自动续期 | 目标 ${targets.length} 个 | 代理 ${CFG.proxyUrl || '直连'} | 登录 ${state ? 'COOKIE_VALUE' : '账密'}${CFG.dryRun ? ' | DRY_RUN' : ''}`);

  if (!fs.existsSync(CFG.shotDir)) fs.mkdirSync(CFG.shotDir, { recursive: true });

  const launchOpts = {
    headless: CFG.headless,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage', '--window-size=1920,1080', `--lang=${CFG.locale}`, '--no-first-run',
    ],
  };
  if (CFG.proxyUrl) {
    const hp = parseProxyHostPort(CFG.proxyUrl);
    // sing-box 未起好/端口残留时直接直连，不穿透脏代理
    const alive = hp ? await tcpProbe(hp.host, hp.port, 5000) : false;
    if (alive) {
      try { launchOpts.proxy = { server: CFG.proxyUrl }; dbg(`🔗 代理存活: ${CFG.proxyUrl}`); } catch (e) { log(`⚠️ 代理参数无效: ${e.message}`); }
    } else {
      log(`⚠️ 代理不可连(${CFG.proxyUrl})，本次直连`);
      CFG.proxyUrl = '';
    }
  }
  if (CFG.channel) launchOpts.channel = CFG.channel;

  // API 预检：未到续期窗口的直接跳过（不开浏览器、不发通知）
  const browserTargets = targets.map((url, i) => ({ url, idx: i + 1 }));
  const toRenew = [];
  const skipped = [];
  for (const t of browserTargets) {
    const id = serverIdOf(t.url);
    const probe = await apiRenewProbe(id);
    if (probe.ok && !probe.due) {
      skipped.push({ ...t, id, expiresAt: probe.expiresAt });
      dbg(`⏭️ [${t.idx}] ${id} 未到续期窗口（到期 ${probe.expiresAt}）`);
    } else {
      if (!probe.ok) log(`ℹ️ [${t.idx}] ${id} 预检不可用（${probe.reason}），走浏览器`);
      toRenew.push({ ...t, id, probe });
    }
  }
  if (!toRenew.length) {
    log(`✅ 全部 ${skipped.length} 个服务器均未到续期窗口，本次不启动浏览器、不发送通知`);
    return;
  }

  const currentIp = await getCurrentIp();
  log(`🎯 出口IP: ${currentIp}`);

  // 启动浏览器
  const results = [];
  const browser = await chromium.launch(launchOpts);
  const ctxOpts = { viewport: { width: 1920, height: 1080 }, userAgent: CFG.ua, locale: CFG.locale, timezoneId: CFG.timezone };
  if (state) ctxOpts.storageState = state;
  const context = await browser.newContext(ctxOpts);

  let authOk = false;
  const first = await context.newPage();
  try {
    if (state) {
      dbg('🍪 使用 COOKIE_VALUE 注入登录态访问目标页');
      await gotoRetry(first, browserTargets[0].url, { waitUntil: 'domcontentloaded', timeout: CFG.navTimeout });
      await sleep(2500);
      if (await isLoggedIn(first)) authOk = true;
      else log('⚠️ COOKIE_VALUE 已失效，降级为账密登录');
    }
    if (!authOk && CFG.email && CFG.password) authOk = await doLogin(first);
    if (!authOk) {
      await safeShot(first, 'login-failed.png');
      await dumpState(context);
      throw new Error('登录失败（COOKIE_VALUE 和账密均不可用）');
    }
    // 导出登录态供本地调试
    await dumpState(context);
  } finally { await first.close().catch(() => {}); }

  for (const t of toRenew) {
    try { results.push(await renewOneServer(context, t.url, t.idx, toRenew.length, t.probe)); }
    catch (e) { log(`❌ 服务器 ${t.idx} 未捕获异常: ${e.message}`); results.push({ idx: t.idx, total: toRenew.length, url: t.url, id: serverIdOf(t.url), status: 'FAIL', before: '-', after: '-', note: e.message.slice(0, 100) }); }
    await sleep(1500);
  }
  const finalState = await context.storageState({ path: path.join(CFG.shotDir, 'storage-state-final.json') }).catch(() => null);
  await browser.close();
  dbg('🏁 浏览器已关闭');

  if (CFG.autoUpdateState && CFG.ghToken) {
    const rw = rememberWebFromState(finalState);
    if (rw && rw !== CFG.cookieValue) {
      dbg('🔄 remember_web 已轮换，回写 Secret COOKIE_VALUE');
      await updateGithubSecret('COOKIE_VALUE', rw);
    } else if (!rw) {
      log('⚠️ 最终登录态未找到 remember_web，跳过回写');
    }
  }

  await reportResults(results, currentIp, skipped.length);
})().catch(async (e) => {
  console.error('❌ 全局致命错误:', e.message);
  const ip = await getCurrentIp();
  await sendTelegram(['🎰 ACLClouds 续期报告', '', '❌ 运行异常', `📧 账号: ${maskEmail()}`, `📝 ${String(e.message).slice(0, 200)}`, '', `🌐 续期使用IP: ${ip}`, `🕒 续期时间：${bjTime()}`].join('\n'));
  process.exit(0); // 同上：异常（登录失败等）也只走 TG 通知，保持绿色
});
