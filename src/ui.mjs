import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR, DATA_DIR, PID_FILE, ensureDir, loadConfig, saveConfig, loadSession, saveSession, clearSession, loadWatchlist, saveWatchlist, readJson, writeJson } from './store.mjs';
import { HttpClient } from './http.mjs';
import { openLoginSession, doLogin, verifySession, fetchIdentity } from './login.mjs';
import { listCourses, SELECTION_TYPES } from './jwxt.mjs';
import { Watcher } from './watcher.mjs';
import { logLine, notify, initFileLog, getLogPath } from './notify.mjs';
import { beginSsoSession, sendSmsCode, submitSmsLogin, submitPasswordLogin, fetchIdpCaptcha } from './sso.mjs';
import { testMail } from './mailer.mjs';
import { Scheduler } from './scheduler.mjs';
import { listHistory, saveSnapshot, loadSnapshot, deleteSnapshot, lastSnapshotAt } from './history.mjs';
import { fetchTimetable } from './timetable.mjs';

const MAX_LOGS = 500;

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const t = Buffer.concat(chunks).toString('utf8');
      if (!t) return resolve({});
      try { resolve(JSON.parse(t)); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function openBrowser(url) {
  try {
    const child = spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch (e) { /* ignore */ }
}

// 判断某个地址上是否已经有本程序在运行
async function probeServer(url) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 3000);
    const r = await fetch(url + 'api/state', { signal: ac.signal });
    clearTimeout(t);
    return r.ok;
  } catch (e) {
    return false;
  }
}

export async function startUi(opts = {}) {
  // 任何未捕获的异常都只记录、不让进程退出：
  // 否则网页端会看到 "Failed to fetch"（本地服务已挂）
  process.on('uncaughtException', (e) => {
    try { logLine('err', '未捕获异常(服务继续运行): ' + (e && e.stack ? e.stack : String(e))); } catch (x) { /* ignore */ }
  });
  process.on('unhandledRejection', (e) => {
    try { logLine('err', '未处理的异步异常(服务继续运行): ' + (e && e.stack ? e.stack : String(e))); } catch (x) { /* ignore */ }
  });
  ensureDir(DATA_DIR);
  initFileLog();
  try { fs.writeFileSync(PID_FILE, String(process.pid), 'utf8'); } catch (e) { /* ignore */ }
  const removePid = () => { try { fs.unlinkSync(PID_FILE); } catch (e) { /* ignore */ } };
  process.on('exit', removePid);
  const cfg = loadConfig();
  if (opts.port) cfg.uiPort = Number(opts.port);
  const sess = loadSession();
  const client = new HttpClient(cfg.baseUrl, {
    strictSSL: cfg.strictSSL,
    timeout: cfg.requestTimeoutMs,
    cookies: sess && sess.cookies ? sess.cookies : null,
  });

  const state = {
    cfg: cfg,
    client: client,
    loggedIn: false,
    account: (cfg.account || (sess && sess.account) || ''),
    pending: null,
    watcher: null,
    logs: [],
    sse: new Set(),
    courses: [],
    lastLoginError: '',
    sso: null,
    identity: null,
    timetable: null,
  };

  if (sess && sess.cookies) {
    const ok = await verifySession(client, cfg);
    state.loggedIn = ok;
    if (!ok) client.clearCookies();
    if (ok) {
      try { state.identity = await fetchIdentity(client, cfg); } catch (e) { state.identity = null; }
      if (state.identity && state.identity.ok) logLine('sys', '已恢复上次的登录会话：' + state.identity.name + '（' + state.identity.role + '）');
      else logLine('sys', '已恢复上次的登录会话');
    } else {
      state.identity = null;
      logLine('sys', '上次的登录会话已失效，请重新登录');
    }
  }

  function pushLog(level, message) {
    logLine(level, message);
    const entry = { level: level, message: message, time: Date.now() };
    state.logs.push(entry);
    if (state.logs.length > MAX_LOGS) state.logs.shift();
    broadcast('log', entry);
  }

  function pushDebug(message) {
    logLine('debug', message);
    const entry = { level: 'debug', message: message, time: Date.now() };
    state.logs.push(entry);
    if (state.logs.length > MAX_LOGS) state.logs.shift();
    broadcast('log', entry);
  }

  function broadcast(type, payload) {
    const frame = 'data: ' + JSON.stringify({ type: type, payload: payload }) + '\n\n';
    for (const res of state.sse) {
      try { res.write(frame); } catch (e) { state.sse.delete(res); }
    }
  }

  function createWatcher() {
    const w = new Watcher(cfg, state.client, loadWatchlist());
    w.on('log', (e) => {
      logLine(e.level, e.message);
      state.logs.push(e);
      if (state.logs.length > MAX_LOGS) state.logs.shift();
      broadcast('log', e);
    });
    w.on('status', (s) => broadcast('status', s));
    w.on('courses', (list) => broadcast('courses', list));
    w.on('grabbed', (g) => broadcast('grabbed', { name: g.course.name, code: g.course.code, message: g.result.message }));
    w.on('session-expired', () => {
      state.loggedIn = false;
      broadcast('session', { loggedIn: false, account: state.account });
    });
    return w;
  }

  // 供定时抓取用的「抓完自动开始蹲课」
  function startWatcherNow() {
    if (!state.loggedIn) return { ok: false, message: '未登录，跳过自动蹲课' };
    const targets = loadWatchlist();
    if (!targets.length) return { ok: false, message: '蹲课清单为空，跳过自动蹲课' };
    if (!state.watcher) state.watcher = createWatcher();
    state.watcher.setTargets(targets);
    state.watcher.start();
    return { ok: true, message: '已自动开始蹲课，监控 ' + targets.length + ' 门课程' };
  }

  const scheduler = new Scheduler(cfg, state.client, { startWatcher: startWatcherNow });
  scheduler.on('log', (e) => {
    state.logs.push(e);
    if (state.logs.length > MAX_LOGS) state.logs.shift();
    broadcast('log', e);
  });
  scheduler.on('capture', (ev) => broadcast('capture', ev));
  scheduler.on('change', (jobs) => broadcast('schedule', jobs));

  async function handleCaptcha(res) {
    const pc = new HttpClient(cfg.baseUrl, { strictSSL: cfg.strictSSL, timeout: cfg.requestTimeoutMs });
    const cap = await openLoginSession(pc, cfg, { keepCookies: false });
    state.pending = { client: pc, at: Date.now() };
    res.writeHead(200, {
      'Content-Type': cap.contentType || 'image/jpeg',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Content-Length': cap.buffer.length,
    });
    res.end(cap.buffer);
  }

  function emailPublic() {
    const e = cfg.email || {};
    return {
      enabled: !!e.enabled,
      smtpHost: e.smtpHost || '',
      smtpPort: e.smtpPort || 465,
      secure: e.secure !== false,
      user: e.user || '',
      from: e.from || '',
      to: e.to || '',
      strictSSL: !!e.strictSSL,
      notifyOnError: !!e.notifyOnError,
      hasPass: !!e.pass,
    };
  }

  async function handleSsoSend(req, res) {
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    if (!username) { sendJson(res, 200, { ok: false, message: '请输入学号' }); return; }
    state.account = username;
    // 每次都重新走一遍 OAuth2 跳转拿全新认证上下文。
    // 复用上一次失败登录留下的旧上下文，正是"第一次能发、之后发不出来"的原因。
    try {
      state.sso = await beginSsoSession(state.client, cfg, { entry: 'portal' });
    } catch (e) {
      state.sso = null;
      pushLog('err', '连接统一认证失败: ' + e.message);
      sendJson(res, 200, { ok: false, message: '连接学校统一认证失败: ' + e.message });
      return;
    }
    if (!state.sso.ok) {
      pushLog('err', '无法连接学校统一认证，请确认已连接校园网或 VPN');
      sendJson(res, 200, { ok: false, message: '无法连接学校统一认证（auth.sztu.edu.cn），请检查校园网/VPN' });
      return;
    }
    let r;
    try {
      r = await sendSmsCode(state.client, cfg, username, state.sso);
    } catch (e) {
      pushLog('warn', '发送验证码异常: ' + e.message);
      sendJson(res, 200, { ok: false, message: '发送验证码异常: ' + e.message });
      return;
    }
    if (!r.ok) pushDebug('发送验证码原始响应: ' + JSON.stringify(r.raw || {}).slice(0, 400));
    pushLog(r.ok ? 'sys' : 'warn', '发送短信验证码: ' + r.message);
    state.smsSent = !!r.ok;
    sendJson(res, 200, { ok: r.ok, message: r.message, validTime: r.validTime });
  }

  async function handleSsoLogin(req, res) {
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const code = String(body.code || '').trim();
    if (!state.smsSent) {
      sendJson(res, 200, { ok: false, message: '还没有成功发送验证码。请先点「发送验证码」，确认手机收到短信后再点登录（发送失败通常是学校限流，等 1 分钟再试）。' });
      return;
    }
    pushLog('sys', '正在提交短信验证码（最多等 60 秒）…');
    let r;
    try {
      let guardTimer = null;
      const guard = new Promise((resolve, reject) => {
        guardTimer = setTimeout(() => reject(new Error('登录超时(60秒)：请求卡住了，请看下面的 [DBG] 日志了解卡在哪一步')), 60000);
      });
      r = await Promise.race([submitSmsLogin(state.client, cfg, {
        username: username,
        code: code,
        captcha: body.captcha || '',
        state: state.sso,
        onTrace: (step, info) => {
          const bits = [];
          if (info && info.status) bits.push('status=' + info.status);
          if (info && info.url) bits.push('url=' + String(info.url).slice(0, 130));
          if (info && info.error) bits.push('error=' + info.error);
          if (info && info.ok !== undefined) bits.push('ok=' + info.ok);
          if (info && info.form) bits.push('form=' + info.form);
          if (info && info.location) bits.push('-> ' + info.location);
          pushDebug('SSO ' + step + ' ' + bits.join(' '));
        },
      }), guard]);
      if (guardTimer) clearTimeout(guardTimer);
    } catch (e) {
      // 超时/异常不等于失败：可能只是回跳慢，先确认教务系统会话是否已经建立
      let recovered = false;
      try { recovered = await verifySession(state.client, cfg); } catch (e2) { recovered = false; }
      if (recovered) {
        state.loggedIn = true;
        state.sso = null;
        state.smsSent = false;
        saveSession({ cookies: state.client.exportCookies(), account: username, method: 'sms', savedAt: Date.now() });
        saveConfig({ account: username, loginMethod: 'sms' });
        cfg.account = username;
        pushLog('good', '等待超时，但检测到教务系统会话已建立，按登录成功处理');
        broadcast('session', { loggedIn: true, account: username });
        sendJson(res, 200, { ok: true, account: username, recovered: true });
        return;
      }
      state.sso = null;
      pushLog('err', '登录异常: ' + e.message);
      sendJson(res, 200, { ok: false, message: '登录异常: ' + e.message });
      return;
    }
    // 无论成功失败都丢弃旧上下文，下次发送验证码时重新建立
    state.sso = null;
    if (!r.ok) {
      pushLog('warn', '短信登录失败[' + (r.stage || '?') + ']: ' + r.message);
      if (r.trace) {
        for (const t of r.trace) pushDebug('   细节: ' + JSON.stringify(t).slice(0, 320));
      }
      sendJson(res, 200, { ok: false, message: r.message, needsCaptcha: !!r.needsCaptcha, stage: r.stage });
      return;
    }
    state.account = username;
    state.loggedIn = true;
    state.pending = null;
    state.smsSent = false;
    saveSession({ cookies: state.client.exportCookies(), account: username, method: 'sms', savedAt: Date.now() });
    saveConfig({ account: username, loginMethod: 'sms' });
    cfg.account = username;
    try { state.identity = await fetchIdentity(state.client, cfg); } catch (e) { state.identity = null; }
    pushLog('sys', '登录成功（手机验证码）：' + (state.identity && state.identity.name ? state.identity.name + ' / ' + state.identity.role + ' / ' : '') + username);
    broadcast('session', { loggedIn: true, account: username });
    sendJson(res, 200, { ok: true, account: username });
  }

  async function handleEmailSave(req, res) {
    const body = await readBody(req);
    const e = body.email || body || {};
    const patch = { email: {} };
    const fields = ['enabled', 'smtpHost', 'smtpPort', 'secure', 'user', 'from', 'to', 'strictSSL', 'notifyOnError'];
    for (const f of fields) if (e[f] !== undefined) patch.email[f] = e[f];
    if (typeof e.pass === 'string' && e.pass !== '') patch.email.pass = e.pass;
    const fresh = saveConfig(patch);
    cfg.email = fresh.email;
    pushLog('sys', '邮件通知配置已保存' + (cfg.email.enabled ? '（已启用）' : '（未启用）'));
    sendJson(res, 200, { ok: true, email: emailPublic() });
  }

  async function handleEmailTest(req, res) {
    const body = await readBody(req);
    const fresh = loadConfig();
    cfg.email = fresh.email;
    if (body && body.to) cfg.email.to = String(body.to);
    if (!cfg.email.smtpHost) { sendJson(res, 200, { ok: false, message: '请先填写 SMTP 服务器地址' }); return; }
    if (!cfg.email.to) { sendJson(res, 200, { ok: false, message: '请先填写收件邮箱' }); return; }
    try {
      await testMail(cfg);
      pushLog('sys', '测试邮件已发送 -> ' + cfg.email.to);
      sendJson(res, 200, { ok: true, message: '测试邮件已发送至 ' + cfg.email.to + '，请查收（含垃圾箱）' });
    } catch (e) {
      pushLog('warn', '测试邮件发送失败: ' + e.message);
      sendJson(res, 200, { ok: false, message: e.message });
    }
  }

  async function handleSsoPasswordLogin(req, res) {
    const body = await readBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username) { sendJson(res, 200, { ok: false, message: '请输入学号' }); return; }
    if (!password) { sendJson(res, 200, { ok: false, message: '请输入密码' }); return; }
    state.account = username;
    if (!state.sso || !state.sso.ok) {
      try {
        state.sso = await beginSsoSession(state.client, cfg, { entry: 'portal' });
      } catch (e) {
        state.sso = null;
        pushLog('err', '连接统一认证失败: ' + e.message);
        sendJson(res, 200, { ok: false, message: '连接学校统一认证失败: ' + e.message });
        return;
      }
    }
    if (!state.sso.ok) {
      sendJson(res, 200, { ok: false, message: '无法连接学校统一认证（auth.sztu.edu.cn），请检查校园网/VPN' });
      return;
    }
    let r;
    try {
      r = await submitPasswordLogin(state.client, cfg, {
        username: username,
        password: password,
        captcha: body.captcha || '',
        state: state.sso,
        onTrace: (step, info) => {
          const bits = [];
          if (info && info.status) bits.push('status=' + info.status);
          if (info && info.url) bits.push('url=' + String(info.url).slice(0, 130));
          if (info && info.error) bits.push('error=' + info.error);
          if (info && info.ok !== undefined) bits.push('ok=' + info.ok);
          if (info && info.form) bits.push('form=' + info.form);
          pushDebug('SSO ' + step + ' ' + bits.join(' '));
        },
      });
    } catch (e) {
      state.sso = null;
      pushLog('err', '统一认证登录异常: ' + e.message);
      sendJson(res, 200, { ok: false, message: '登录异常: ' + e.message });
      return;
    }
    state.sso = null;
    if (!r.ok) {
      pushLog('warn', '统一认证登录失败[' + (r.stage || '?') + ']: ' + r.message);
      if (r.trace) {
        for (const t of r.trace) pushDebug('   细节: ' + JSON.stringify(t).slice(0, 360));
      }
      sendJson(res, 200, { ok: false, message: r.message, needsCaptcha: !!r.needsCaptcha, stage: r.stage });
      return;
    }
    state.loggedIn = true;
    state.pending = null;
    saveSession({ cookies: state.client.exportCookies(), account: username, method: 'sso', savedAt: Date.now() });
    saveConfig({ account: username, loginMethod: 'sso' });
    cfg.account = username;
    try { state.identity = await fetchIdentity(state.client, cfg); } catch (e) { state.identity = null; }
    pushLog('sys', '登录成功（统一认证）：' + (state.identity && state.identity.name ? state.identity.name + ' / ' + state.identity.role + ' / ' : '') + username);
    broadcast('session', { loggedIn: true, account: username });
    sendJson(res, 200, { ok: true, account: username });
  }

  async function handleLogin(req, res) {
    const body = await readBody(req);
    if (!state.pending || Date.now() - state.pending.at > 180000) {
      const pc = new HttpClient(cfg.baseUrl, { strictSSL: cfg.strictSSL, timeout: cfg.requestTimeoutMs });
      await openLoginSession(pc, cfg, { keepCookies: false });
      state.pending = { client: pc, at: Date.now() };
    }
    const pc = state.pending.client;
    const r = await doLogin(pc, cfg, body.account, body.password, body.code);
    if (!r.ok) {
      state.lastLoginError = r.message;
      pushLog('warn', '登录失败: ' + r.message);
      sendJson(res, 200, { ok: false, error: r.error, message: r.message });
      return;
    }
    state.client.clearCookies();
    state.client.importCookies(pc.exportCookies());
    state.account = body.account;
    state.loggedIn = true;
    state.pending = null;
    saveSession({ cookies: state.client.exportCookies(), account: body.account, savedAt: Date.now() });
    const patch = { account: body.account };
    if (cfg.savePassword) patch.password = body.password;
    saveConfig(patch);
    cfg.account = body.account;
    pushLog('sys', '登录成功: ' + body.account);
    broadcast('session', { loggedIn: true, account: body.account });
    sendJson(res, 200, { ok: true, account: body.account });
  }

  async function handleCourses(res, url) {
    const q = url.searchParams.get('q') || '';
    const type = url.searchParams.get('type') || cfg.selectionType || 'ggxxk';
    cfg.selectionType = type;
    if (!state.loggedIn) {
      sendJson(res, 200, { ok: false, courses: [], error: '尚未登录教务系统', sessionExpired: true });
      return;
    }
    const r = await listCourses(state.client, cfg, { keyword: q, type: type, reenter: url.searchParams.get('reenter') === '1' });
    if (r.sessionExpired) {
      state.loggedIn = false;
      broadcast('session', { loggedIn: false, account: state.account });
      pushLog('err', '会话已过期，请重新登录');
    }
    if (r.ok) state.courses = r.courses;
    // 手动刷新时自动存一份历史快照（同类型 60 秒内不重复存）
    if (r.ok && r.courses && r.courses.length) {
      if (Date.now() - lastSnapshotAt(type) > 60000) {
        const entry = saveSnapshot(cfg, { type: type, typeName: r.typeName, round: r.round, courses: r.courses, source: 'refresh' });
        if (entry && !entry.error) pushLog('sys', '已记录快照 ' + entry.id + '（' + entry.total + ' 门，有余量 ' + entry.withSpot + '）');
        else if (entry && entry.error) pushLog('warn', '记录快照失败: ' + entry.error);
      }
    }
    sendJson(res, 200, {
      ok: r.ok,
      courses: r.courses || [],
      total: r.total || 0,
      endpoint: r.endpoint || (cfg.endpoints && cfg.endpoints.list),
      type: r.type || type,
      typeName: r.typeName || '',
      round: r.round || cfg.__xkRound || null,
      rounds: r.rounds || null,
      error: r.error || null,
      sessionExpired: !!r.sessionExpired,
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const file = path.join(ROOT_DIR, 'ui.html');
      const html = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': html.length });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && p === '/api/state') {
      sendJson(res, 200, {
        loggedIn: state.loggedIn,
        account: state.account,
        targets: loadWatchlist(),
        watcher: state.watcher ? state.watcher.snapshot() : null,
        logs: state.logs.slice(-200),
        email: emailPublic(),
        logPath: getLogPath(),
        identity: state.identity,
        config: {
          baseUrl: cfg.baseUrl,
          pollIntervalMs: cfg.pollIntervalMs,
          dryRun: cfg.dryRun,
          savePassword: cfg.savePassword,
          loginMethod: cfg.loginMethod || 'sms',
          selectionType: cfg.selectionType || 'ggxxk',
        },
        types: Object.keys(SELECTION_TYPES).map((k) => ({ key: k, name: SELECTION_TYPES[k].name })),
        round: cfg.__xkRound || null,
        schedule: scheduler.list(),
      });
      return;
    }
    if (req.method === 'GET' && p === '/api/captcha') {
      await handleCaptcha(res);
      return;
    }
    if (req.method === 'GET' && p === '/api/sso/captcha') {
      if (!state.sso || !state.sso.ok) state.sso = await beginSsoSession(state.client, cfg, { entry: 'portal' });
      const cap = await fetchIdpCaptcha(state.client);
      res.writeHead(200, {
        'Content-Type': cap.contentType || 'image/jpeg',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Content-Length': cap.buffer.length,
      });
      res.end(cap.buffer);
      return;
    }
    if (req.method === 'POST' && p === '/api/sso/password') {
      await handleSsoPasswordLogin(req, res);
      return;
    }
    if (req.method === 'POST' && p === '/api/sso/send') {
      await handleSsoSend(req, res);
      return;
    }
    if (req.method === 'POST' && p === '/api/sso/login') {
      await handleSsoLogin(req, res);
      return;
    }
    if (req.method === 'GET' && p === '/api/email') {
      sendJson(res, 200, { ok: true, email: emailPublic() });
      return;
    }
    if (req.method === 'POST' && p === '/api/email') {
      await handleEmailSave(req, res);
      return;
    }
    if (req.method === 'POST' && p === '/api/email/test') {
      await handleEmailTest(req, res);
      return;
    }
    if (req.method === 'POST' && p === '/api/login') {
      await handleLogin(req, res);
      return;
    }
    if (req.method === 'POST' && p === '/api/logout') {
      if (state.watcher) state.watcher.stop('退出登录');
      state.client.clearCookies();
      state.loggedIn = false;
      state.pending = null;
      state.sso = null;
      clearSession();
      broadcast('session', { loggedIn: false, account: '' });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'GET' && p === '/api/courses') {
      await handleCourses(res, url);
      return;
    }
    if (req.method === 'POST' && p === '/api/targets') {
      const body = await readBody(req);
      const targets = Array.isArray(body.targets) ? body.targets : [];
      saveWatchlist(targets);
      if (state.watcher) state.watcher.setTargets(targets);
      pushLog('sys', '蹲课清单已更新：' + targets.length + ' 门课程');
      sendJson(res, 200, { ok: true, count: targets.length });
      return;
    }
    if (req.method === 'POST' && p === '/api/watch') {
      const body = await readBody(req);
      if (body.intervalMs) {
        cfg.pollIntervalMs = Math.max(cfg.minIntervalMs || 300, Number(body.intervalMs) || 1000);
        saveConfig({ pollIntervalMs: cfg.pollIntervalMs });
      }
      if (body.type) {
        cfg.selectionType = String(body.type);
        saveConfig({ selectionType: cfg.selectionType });
      }
      if (body.dryRun !== undefined) {
        cfg.dryRun = !!body.dryRun;
        saveConfig({ dryRun: cfg.dryRun });
      }
      if (body.action === 'stop') {
        if (state.watcher) state.watcher.stop('手动停止');
        sendJson(res, 200, { ok: true, watcher: state.watcher ? state.watcher.snapshot() : null });
        return;
      }
      if (!state.loggedIn) { sendJson(res, 400, { ok: false, error: '请先登录教务系统' }); return; }
      const targets = loadWatchlist();
      if (!targets.length) { sendJson(res, 400, { ok: false, error: '蹲课清单为空，请先勾选课程' }); return; }
      if (!state.watcher) state.watcher = createWatcher();
      state.watcher.setTargets(targets);
      const started = state.watcher.start();
      sendJson(res, 200, { ok: started, watcher: state.watcher.snapshot() });
      return;
    }
    async function handleTimetable(res2, force) {
      if (!state.loggedIn) {
        const cached = readJson(path.join(DATA_DIR, 'timetable-cache.json'), null);
        if (cached) { cached.cached = true; cached.stale = true; sendJson(res2, 200, cached); return; }
        sendJson(res2, 200, { ok: false, sessionExpired: true, error: '未登录，且没有缓存的课表' });
        return;
      }
      if (!force && state.timetable && Date.now() - (state.timetable.fetchedAt || 0) < 5 * 60 * 1000) {
        const mem = Object.assign({}, state.timetable, { fromMemory: true, ageMs: Date.now() - (state.timetable.fetchedAt || 0) });
        sendJson(res2, 200, mem);
        return;
      }
      let r;
      try { r = await fetchTimetable(state.client, cfg); } catch (e) { r = { ok: false, error: e.message }; }
      if (r.ok) {
        state.timetable = r;
        try { writeJson(path.join(DATA_DIR, 'timetable-cache.json'), r); } catch (e) { /* ignore */ }
        sendJson(res2, 200, r);
        return;
      }
      const cached = readJson(path.join(DATA_DIR, 'timetable-cache.json'), null);
      if (cached) {
        cached.cached = true;
        cached.stale = true;
        cached.fetchError = r.error;
        sendJson(res2, 200, cached);
        return;
      }
      sendJson(res2, 200, r);
    }

    if (req.method === 'GET' && p === '/api/history') {
      sendJson(res, 200, { ok: true, items: listHistory(url.searchParams.get('type') || '') });
      return;
    }
    if (req.method === 'GET' && p === '/api/history/item') {
      const snap = loadSnapshot(url.searchParams.get('id') || '');
      sendJson(res, 200, snap ? { ok: true, snapshot: snap } : { ok: false, error: '快照不存在' });
      return;
    }
    if (req.method === 'POST' && p === '/api/history/save') {
      const body = await readBody(req);
      const type = body.type || cfg.selectionType || 'ggxxk';
      const courses = Array.isArray(body.courses) ? body.courses : (state.courses || []);
      if (!courses.length) { sendJson(res, 200, { ok: false, error: '没有可保存的课程数据' }); return; }
      const entry = saveSnapshot(cfg, {
        type: type, typeName: body.typeName || (SELECTION_TYPES[type] && SELECTION_TYPES[type].name) || type,
        round: body.round || cfg.__xkRound || null, courses: courses, source: 'manual',
      });
      pushLog(entry && !entry.error ? 'sys' : 'warn', entry && !entry.error
        ? ('已记录快照 ' + entry.id + '（' + entry.total + ' 门）')
        : ('记录快照失败: ' + (entry && entry.error)));
      sendJson(res, 200, { ok: !(entry && entry.error), entry: entry, items: listHistory('') });
      return;
    }
    if (req.method === 'POST' && p === '/api/history/delete') {
      const body = await readBody(req);
      const r2 = deleteSnapshot(body.id || '');
      sendJson(res, 200, { ok: r2.ok, error: r2.error, items: listHistory('') });
      return;
    }
    if (req.method === 'GET' && p === '/api/timetable') {
      await handleTimetable(res, false);
      return;
    }
    if (req.method === 'POST' && p === '/api/timetable/refresh') {
      await handleTimetable(res, true);
      return;
    }
    if (req.method === 'GET' && p === '/api/identity') {
      if (!state.loggedIn) { sendJson(res, 200, { ok: false, sessionExpired: true }); return; }
      try { state.identity = await fetchIdentity(state.client, cfg); } catch (e) { /* ignore */ }
      sendJson(res, 200, state.identity || { ok: false });
      return;
    }
    if (req.method === 'GET' && p === '/api/schedule') {
      sendJson(res, 200, { ok: true, jobs: scheduler.list() });
      return;
    }
    if (req.method === 'POST' && p === '/api/schedule') {
      const body = await readBody(req);
      if (body.action === 'delete') {
        scheduler.remove(body.id);
        sendJson(res, 200, { ok: true, jobs: scheduler.list() });
        return;
      }
      if (body.action === 'toggle') {
        scheduler.setEnabled(body.id, !!body.enabled);
        sendJson(res, 200, { ok: true, jobs: scheduler.list() });
        return;
      }
      if (body.action === 'run') {
        const r = scheduler.runNow(body.id);
        sendJson(res, 200, { ok: r.ok, error: r.error, jobs: scheduler.list() });
        return;
      }
      const r = scheduler.add(body);
      sendJson(res, 200, { ok: r.ok, error: r.error || null, jobs: scheduler.list() });
      return;
    }
    if (req.method === 'POST' && p === '/api/capture') {
      const body = await readBody(req);
      const types = Array.isArray(body.types) && body.types.length ? body.types : [cfg.selectionType || 'ggxxk'];
      const results = await scheduler.capture(types, { manual: true, by: 'web' });
      sendJson(res, 200, { ok: results.some((r) => r.ok), results: results });
      return;
    }
    if (req.method === 'GET' && p === '/api/schedule/snapshots') {
      const snap = scheduler.latestSnapshot(url.searchParams.get('type') || 'ggxxk');
      sendJson(res, 200, { ok: !!snap, snapshot: snap });
      return;
    }
    if (req.method === 'GET' && p === '/api/logs') {
      let text = '';
      try { text = fs.readFileSync(getLogPath(), 'utf8'); } catch (e) { text = ''; }
      if (!text) {
        text = state.logs.map((l) => '[' + new Date(l.time).toLocaleTimeString('zh-CN', { hour12: false }) + '][' + String(l.level).toUpperCase() + '] ' + l.message).join('\n');
      }
      const lines = text.split('\n');
      const tail = lines.slice(Math.max(0, lines.length - 500)).join('\n');
      const body = Buffer.from(tail, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      state.sse.add(res);
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch (e) { /* ignore */ } }, 15000);
      req.on('close', () => { clearInterval(ka); state.sse.delete(res); });
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      try { sendJson(res, 500, { error: e.message }); } catch (e2) { /* ignore */ }
    });
  });

  const url = 'http://127.0.0.1:' + cfg.uiPort + '/';
  try {
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(cfg.uiPort, '127.0.0.1', resolve);
    });
  } catch (e) {
    if (e && e.code === 'EADDRINUSE') {
      const alive = await probeServer(url);
      if (alive) {
        logLine('sys', '服务已经在运行：' + url);
        logLine('sys', '已为你打开浏览器。若要重启，请先双击 stop.bat 再启动。');
        if (cfg.autoOpenBrowser !== false) openBrowser(url);
        try { server.close(); } catch (e2) { /* ignore */ }
        return { server: null, state: state, url: url, alreadyRunning: true };
      }
      logLine('err', '端口 ' + cfg.uiPort + ' 已被其他程序占用，无法启动。');
      logLine('err', '换一个端口即可，例如：node src/cli.mjs ui --port 8788');
      try { server.close(); } catch (e2) { /* ignore */ }
      process.exitCode = 1;
      return { server: null, state: state, url: url, failed: true };
    }
    throw e;
  }
  logLine('sys', '蹲课控制台已启动: ' + url);
  logLine('sys', '教务系统: ' + cfg.baseUrl);
  scheduler.start();
  if (cfg.autoOpenBrowser !== false) openBrowser(url);

  const shutdown = () => {
    try { scheduler.stop(); } catch (e) { /* ignore */ }
    try { if (state.watcher) state.watcher.stop('进程退出'); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
    removePid();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, state, url };
}

export default { startUi };
