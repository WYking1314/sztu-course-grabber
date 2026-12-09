import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ROOT_DIR, DATA_DIR, DUMP_DIR, CAPTCHA_FILE, ensureDir,
  loadConfig, saveConfig, loadSession, saveSession, clearSession,
  loadWatchlist, saveWatchlist, writeBinary, writeJson, readJson,
} from './store.mjs';
import { HttpClient } from './http.mjs';
import { openLoginSession, doLogin, verifySession, fetchIdentity } from './login.mjs';
import { listCourses, enrollCourse } from './jwxt.mjs';
import { Watcher } from './watcher.mjs';
import { logLine, playAlert } from './notify.mjs';
import { beginSsoSession, sendSmsCode, submitSmsLogin, submitPasswordLogin, checkCaptchaRequired, fetchIdpCaptcha } from './sso.mjs';
import { testMail } from './mailer.mjs';
import { Scheduler, SNAP_DIR } from './scheduler.mjs';
import { listHistory, saveSnapshot } from './history.mjs';
import { startUi } from './ui.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';

function flag(name, def) {
  const i = argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = argv[i + 1];
  if (v === undefined || v.indexOf('--') === 0) return true;
  return v;
}
function has(name) { return argv.indexOf('--' + name) !== -1; }

function newClient(cfg, withSession) {
  const sess = withSession ? loadSession() : null;
  return new HttpClient(cfg.baseUrl, {
    strictSSL: cfg.strictSSL,
    timeout: cfg.requestTimeoutMs,
    cookies: sess && sess.cookies ? sess.cookies : null,
  });
}

function openFile(file) {
  try {
    const child = spawn('cmd', ['/c', 'start', '', file], { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch (e) { /* ignore */ }
}

function ask(question, hidden) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    process.stdout.write(question);
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    let buf = '';
    const onData = (chunk) => {
      const s = chunk.toString('utf8');
      for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '\r' || c === '\n') {
          stdin.removeListener('data', onData);
          if (stdin.isTTY) stdin.setRawMode(!!wasRaw);
          stdin.pause();
          process.stdout.write('\n');
          resolve(buf);
          return;
        }
        if (c === '\u0003') { process.stdout.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') {
          if (buf.length) { buf = buf.slice(0, -1); if (!hidden) process.stdout.write('\b \b'); }
          continue;
        }
        buf += c;
        if (!hidden) process.stdout.write(c);
      }
    };
    stdin.on('data', onData);
  });
}

function remainText(c) {
  if (c.remain === null) return '未知';
  return String(c.remain);
}

function printCourses(courses) {
  const groups = {};
  courses.forEach((c, idx) => {
    const k = c.category || '未分类';
    if (!groups[k]) groups[k] = [];
    groups[k].push({ c: c, idx: idx });
  });
  Object.keys(groups).sort().forEach((k) => {
    console.log('');
    console.log('==== 课程类别: ' + k + '  (' + groups[k].length + ' 门) ====');
    groups[k].forEach((item) => {
      const c = item.c;
      const no = '#' + String(item.idx + 1);
      const remain = '余量 ' + remainText(c);
      const xk = c.enrolled === null ? '已选?' : '已选 ' + c.enrolled;
      console.log('  ' + no.padEnd(6) + '[' + remain + ' / ' + xk + ']  ' + c.name + '  (' + c.code + ')  ' + c.teacher + '  ' + c.time + (c.place ? ' @ ' + c.place : ''));
    });
  });
}

async function cmdLogin() {
  const cfg = loadConfig();
  const client = newClient(cfg, false);
  logLine('sys', '正在获取验证码…');
  const cap = await openLoginSession(client, cfg, { keepCookies: false });
  writeBinary(CAPTCHA_FILE, cap.buffer);
  logLine('sys', '验证码图片已保存: ' + CAPTCHA_FILE);
  openFile(CAPTCHA_FILE);
  console.log('已尝试打开验证码图片，若未弹出请手动打开上面的路径。');
  const account = ((await ask('账号(学号): ')) || '').trim() || cfg.account;
  const password = await ask('密码(不回显): ', true);
  const code = (await ask('验证码: ')).trim();
  const r = await doLogin(client, cfg, account, password, code);
  if (!r.ok) {
    logLine('err', '登录失败: ' + r.message);
    process.exitCode = 1;
    return;
  }
  saveSession({ cookies: client.exportCookies(), account: account, savedAt: Date.now() });
  const patch = { account: account };
  if (cfg.savePassword) patch.password = password;
  saveConfig(patch);
  logLine('good', '登录成功，会话已保存到 data/session.json');
}

async function cmdSsoLogin() {
  const cfg = loadConfig();
  const client = newClient(cfg, false);
  logLine('sys', '正在连接学校统一认证 (auth.sztu.edu.cn)…');
  const st = await beginSsoSession(client, cfg, { entry: 'portal' });
  if (!st.ok) { logLine('err', '无法连接统一认证，请确认已连接校园网或 VPN'); process.exitCode = 1; return; }
  logLine('sys', '学校启用的认证方式: [' + (st.authMethods.join(', ') || '未知') + ']   (1=用户名密码 4=短信)');
  if (!st.passwordLoginEnabled) { logLine('err', '学校未启用「用户名密码」认证，无法登录'); process.exitCode = 1; return; }
  const account = ((await ask('学号: ')) || '').trim() || cfg.account;
  if (!account) { logLine('err', '请输入学号'); process.exitCode = 1; return; }
  const password = await ask('密码(不回显): ', true);
  if (!password) { logLine('err', '请输入密码'); process.exitCode = 1; return; }
  let captcha = '';
  const need = await checkCaptchaRequired(client, cfg, account, st, '1');
  if (need.required) {
    logLine('warn', '学校要求输入图形验证码');
    const cap = await fetchIdpCaptcha(client);
    writeBinary(CAPTCHA_FILE, cap.buffer);
    logLine('sys', '验证码图片: ' + CAPTCHA_FILE);
    openFile(CAPTCHA_FILE);
    captcha = (await ask('图形验证码: ')).trim();
  }
  const r = await submitPasswordLogin(client, cfg, { username: account, password: password, captcha: captcha, state: st });
  if (!r.ok) {
    logLine('err', '登录失败: ' + r.message);
    if (r.trace) for (const t of r.trace) logLine('debug', '   细节: ' + JSON.stringify(t).slice(0, 360));
    process.exitCode = 1;
    return;
  }
  saveSession({ cookies: client.exportCookies(), account: account, method: 'sso', savedAt: Date.now() });
  saveConfig({ account: account, loginMethod: 'sso' });
  logLine('good', '登录成功，会话已保存到 data/session.json');
}

async function cmdSmsLogin() {
  const cfg = loadConfig();
  const client = newClient(cfg, false);
  const account = ((await ask('学号: ')) || '').trim() || cfg.account;
  if (!account) { logLine('err', '请输入学号'); process.exitCode = 1; return; }
  logLine('sys', '正在连接学校统一认证 (auth.sztu.edu.cn)…');
  const st = await beginSsoSession(client, cfg, { entry: 'portal' });
  if (!st.ok) { logLine('err', '无法连接统一认证，请确认已连接校园网或 VPN'); process.exitCode = 1; return; }
  if (!st.smsLoginEnabled) {
    logLine('warn', '经检测，学校只启用了认证方式 [' + st.authMethods.join(', ') + ']，其中不含短信(4)。');
    logLine('warn', '短信接口虽然可用，但登录必然失败，请改用: node src/cli.mjs sso-login');
    process.exitCode = 1;
    return;
  }
  logLine('sys', '正在向 ' + account + ' 绑定的手机号发送短信验证码…');
  const sent = await sendSmsCode(client, cfg, account, st);
  if (!sent.ok) { logLine('err', '发送验证码失败: ' + sent.message); process.exitCode = 1; return; }
  logLine('good', sent.message + (sent.validTime ? ('（' + sent.validTime + ' 分钟内有效）') : ''));
  const code = (await ask('短信验证码: ')).trim();
  const r = await submitSmsLogin(client, cfg, { username: account, code: code, state: st });
  if (!r.ok) { logLine('err', '登录失败: ' + r.message); process.exitCode = 1; return; }
  saveSession({ cookies: client.exportCookies(), account: account, method: 'sms', savedAt: Date.now() });
  saveConfig({ account: account, loginMethod: 'sms' });
  logLine('good', '登录成功，会话已保存到 data/session.json');
}

async function cmdMail() {
  const cfg = loadConfig();
  const patch = { email: {} };
  const map = { host: 'smtpHost', port: 'smtpPort', user: 'user', pass: 'pass', from: 'from', to: 'to' };
  for (const k of Object.keys(map)) {
    const v = flag(k, null);
    if (v !== null && typeof v !== 'boolean') patch.email[map[k]] = (k === 'port' ? Number(v) : v);
  }
  if (has('enable')) patch.email.enabled = true;
  if (has('disable')) patch.email.enabled = false;
  if (has('ssl')) patch.email.secure = true;
  if (has('starttls')) patch.email.secure = false;
  if (has('on-error')) patch.email.notifyOnError = true;
  if (Object.keys(patch.email).length) {
    const fresh = saveConfig(patch);
    logLine('sys', '邮件配置已更新');
    const show = Object.assign({}, fresh.email);
    if (show.pass) show.pass = '******';
    console.log(JSON.stringify(show, null, 2));
  } else {
    console.log('当前邮件配置 (data/config.json):');
    const show = Object.assign({}, cfg.email);
    if (show.pass) show.pass = '******';
    console.log(JSON.stringify(show, null, 2));
    console.log('');
    console.log('配置示例:');
    console.log('  node src/cli.mjs mail --host smtp.qq.com --port 465 --ssl --user you@qq.com --pass 授权码 --to you@qq.com --enable');
    console.log('  node src/cli.mjs mail-test');
  }
}

async function cmdMailTest() {
  const cfg = loadConfig();
  const to = flag('to', null);
  if (to && typeof to !== 'boolean') cfg.email.to = to;
  if (!cfg.email.smtpHost) { logLine('err', '请先配置 SMTP 服务器，例如: node src/cli.mjs mail --host smtp.qq.com --port 465 --ssl --user you@qq.com --pass 授权码 --to you@qq.com --enable'); process.exitCode = 1; return; }
  if (!cfg.email.to) { logLine('err', '请先配置收件邮箱 (--to)'); process.exitCode = 1; return; }
  logLine('sys', '正在通过 ' + cfg.email.smtpHost + ':' + cfg.email.smtpPort + ' 发送测试邮件到 ' + cfg.email.to + ' …');
  try {
    await testMail(cfg);
    logLine('good', '测试邮件已发送，请查收（也看看垃圾箱）');
  } catch (e) {
    logLine('err', '发送失败: ' + e.message);
    process.exitCode = 1;
  }
}

function printJobs(jobs) {
  if (!jobs.length) { console.log('（没有定时任务）'); return; }
  jobs.forEach((j) => {
    console.log('  ' + j.id + '  ' + j.name);
    console.log('      时间: ' + (j.mode === 'daily' ? '每天 ' + j.when : '一次性 ' + j.when)
      + '   类别: ' + j.types.join(',') + (j.watch ? '   抓完自动蹲课' : ''));
    console.log('      下次: ' + (j.done ? '已完成' : (j.nextAtText || '-')));
    if (j.lastResult) console.log('      上次: ' + j.lastResult);
  });
}

async function cmdCapture() {
  const cfg = loadConfig();
  const client = newClient(cfg, true);
  const t = flag('type', null);
  const types = (typeof t === 'string' && t) ? t.split(',') : [cfg.selectionType || 'ggxxk'];
  const sched = new Scheduler(cfg, client, {});
  logLine('sys', '开始抓取: ' + types.join(', '));
  const results = await sched.capture(types, { by: 'cli' });
  let bad = 0;
  for (const r of results) {
    if (r.ok) logLine('good', (r.typeName || r.type) + ': ' + r.total + ' 门，有余量 ' + r.withSpot + ' 门');
    else { bad += 1; logLine('err', (r.type || '') + ' 抓取失败: ' + r.error); }
  }
  logLine('sys', '快照目录: ' + SNAP_DIR);
  if (bad) process.exitCode = 1;
}

async function cmdSchedule() {
  const sub = argv[1] || 'list';
  const cfg = loadConfig();
  const client = newClient(cfg, true);
  const sched = new Scheduler(cfg, client, {});
  if (sub === 'list' || sub === 'ls') {
    printJobs(sched.list());
    return;
  }
  if (sub === 'add') {
    const when = flag('when', null) === true ? '' : flag('when', null);
    if (!when) { logLine('err', '请用 --when 指定时间，例如 --when "09:00" 或 --when "2026-12-10 09:00"'); process.exitCode = 1; return; }
    const nameArg = flag('name', null);
    const typesArg = flag('types', null);
    const types = (typeof typesArg === 'string' && typesArg) ? typesArg.split(',') : [cfg.selectionType || 'ggxxk'];
    const r = sched.add({
      when: when,
      name: (typeof nameArg === 'string' && nameArg) ? nameArg : undefined,
      types: types,
      watch: has('watch'),
    });
    if (!r.ok) { logLine('err', r.error); process.exitCode = 1; return; }
    logLine('good', '已添加: ' + r.job.name + ' -> ' + new Date(r.job.nextAt).toLocaleString('zh-CN', { hour12: false }));
    printJobs(sched.list());
    return;
  }
  if (sub === 'rm' || sub === 'delete' || sub === 'del') {
    const id = argv[2];
    if (!id) { logLine('err', '用法: schedule rm <任务id>'); process.exitCode = 1; return; }
    const r = sched.remove(id);
    logLine(r.ok ? 'good' : 'warn', r.ok ? '已删除 ' + id : '没找到 ' + id);
    printJobs(sched.list());
    return;
  }
  if (sub === 'run' || sub === 'daemon') {
    logLine('sys', '定时抓取守护进程启动（Ctrl+C 退出）…');
    sched.start();
    setInterval(function () {}, 1 << 30); // 保活
    process.on('SIGINT', function () { sched.stop(); process.exit(0); });
    return;
  }
  console.log('用法: schedule list | add --when "09:00" [--types ggxxk,bxqjhxk] [--watch] [--name x] | rm <id> | run');
}

async function cmdHistory() {
  const sub = argv[1] || 'list';
  if (sub === 'list' || sub === 'ls') {
    const items = listHistory(typeof flag('type', null) === 'string' ? flag('type', null) : '');
    if (!items.length) { console.log('（没有历史快照）'); return; }
    items.forEach((e) => {
      console.log('  ' + e.id);
      console.log('      ' + e.atText + '  ' + (e.typeName || e.type) + '  ' + e.total + ' 门 / 有余量 ' + e.withSpot + '  [' + e.source + ']');
    });
    return;
  }
  if (sub === 'import') {
    const f = flag('file', null);
    const file = (typeof f === 'string' && f) ? f : 'data/last-list.json';
    const a = readJson(file, null);
    if (!a || !Array.isArray(a.courses) || !a.courses.length) { logLine('err', '文件里没有课程数据: ' + file); process.exitCode = 1; return; }
    const e = saveSnapshot(loadConfig(), {
      type: (a.courses[0] && a.courses[0].type) || 'ggxxk',
      typeName: '公选课选课',
      courses: a.courses,
      source: 'import',
      at: a.at,
    });
    if (e.error) { logLine('err', '导入失败: ' + e.error); process.exitCode = 1; return; }
    logLine('good', '已导入 ' + e.total + ' 门课程（有余量 ' + e.withSpot + '）-> ' + e.id);
    return;
  }
  console.log('用法: history list [--type ggxxk] | history import [--file data/last-list.json]');
}

async function cmdWhoami() {
  const cfg = loadConfig();
  const client = newClient(cfg, true);
  if (!loadSession()) { logLine('err', '尚未登录，请先运行 sso-login'); process.exitCode = 1; return; }
  const ok = await verifySession(client, cfg);
  if (!ok) { logLine('err', '会话已失效，请重新登录'); process.exitCode = 1; return; }
  const id = await fetchIdentity(client, cfg);
  if (!id.ok) { logLine('warn', '会话有效，但没从首页读到姓名'); process.exitCode = 1; return; }
  logLine('good', '当前登录身份：' + id.name + '（' + id.role + '）');
  console.log('  账号: ' + (loadSession().account || ''));
  console.log('  验证方式: 读取教务系统受保护的学生首页 /jsxsd/framework/xsMain.jsp');
}

async function cmdList() {
  const cfg = loadConfig();
  const client = newClient(cfg, true);
  const keyword = typeof flag('keyword', '') === 'string' ? flag('keyword', '') : '';
  const typeArg = flag('type', null);
  const type = (typeArg && typeof typeArg === 'string') ? typeArg : (cfg.selectionType || 'ggxxk');
  const r = await listCourses(client, cfg, { keyword: keyword, type: type });
  if (!r.ok) {
    logLine('err', r.sessionExpired ? '会话已过期，请先运行: node src/cli.mjs login' : ('查询失败: ' + r.error));
    process.exitCode = 1;
    return;
  }
  ensureDir(DATA_DIR);
  writeJson(path.join(DATA_DIR, 'last-list.json'), { at: Date.now(), keyword: keyword, courses: r.courses });
  if (has('json')) {
    console.log(JSON.stringify(r.courses, null, 2));
    return;
  }
  console.log('接口: ' + r.endpoint + '   共 ' + r.courses.length + ' 门课程');
  const onlyAvail = has('avail');
  const shown = onlyAvail ? r.courses.filter((c) => c.remain === null || c.remain > 0) : r.courses;
  printCourses(shown);
  console.log('');
  console.log('提示: 用  node src/cli.mjs pick <编号,编号>  |  pick cat:类别名  |  pick all  加入蹲课清单');
}

async function cmdPick() {
  const last = readJson(path.join(DATA_DIR, 'last-list.json'), null);
  if (has('clear')) {
    saveWatchlist([]);
    logLine('sys', '蹲课清单已清空');
    return;
  }
  if (!last || !Array.isArray(last.courses) || !last.courses.length) {
    logLine('err', '没有课程缓存，请先运行: node src/cli.mjs list');
    return;
  }
  const arg = argv[1] || '';
  let picked = [];
  if (arg === 'all') {
    picked = last.courses.slice();
  } else if (arg.indexOf('cat:') === 0) {
    const name = arg.slice(4).trim();
    picked = last.courses.filter((c) => (c.category || '未分类') === name);
  } else if (arg.indexOf('match:') === 0) {
    const kw = arg.slice(6).trim();
    picked = last.courses.filter((c) => (c.name + ' ' + c.code + ' ' + c.teacher).indexOf(kw) >= 0);
  } else if (arg) {
    const idxs = arg.split(',').map((x) => parseInt(x.trim(), 10)).filter((n) => Number.isFinite(n));
    picked = idxs.map((n) => last.courses[n - 1]).filter(Boolean);
  } else {
    logLine('err', '用法: pick <编号,编号>  |  pick cat:类别名  |  pick match:关键字  |  pick all');
    return;
  }
  if (!picked.length) { logLine('warn', '没有匹配到课程'); return; }
  const current = loadWatchlist();
  const seen = new Set(current.map((t) => t.key));
  for (const c of picked) {
    const t = { key: c.id || c.code || c.name, id: c.id, code: c.code, name: c.name, category: c.category };
    if (!seen.has(t.key)) { current.push(t); seen.add(t.key); }
  }
  saveWatchlist(current);
  logLine('good', '已加入 ' + picked.length + ' 门课程，当前蹲课清单共 ' + current.length + ' 门');
}

function cmdPicks() {
  const list = loadWatchlist();
  if (!list.length) { logLine('warn', '蹲课清单为空'); return; }
  console.log('当前蹲课清单 (' + list.length + ' 门):');
  list.forEach((t, i) => {
    console.log('  ' + String(i + 1).padStart(3) + '. ' + t.name + '  [' + (t.code || '') + ']  ' + (t.category || ''));
  });
}

async function cmdWatch() {
  const cfg = loadConfig();
  const interval = flag('interval', null);
  if (interval) cfg.pollIntervalMs = Math.max(cfg.minIntervalMs || 300, parseInt(interval, 10) || 1000);
  if (has('dry')) cfg.dryRun = true;
  const client = newClient(cfg, true);
  if (!loadSession()) { logLine('err', '尚未登录，请先运行: node src/cli.mjs login'); process.exitCode = 1; return; }
  const targets = loadWatchlist();
  if (!targets.length) { logLine('err', '蹲课清单为空，请先运行 list + pick'); process.exitCode = 1; return; }
  const w = new Watcher(cfg, client, targets);
  let lastRound = 0;
  w.on('log', (e) => logLine(e.level, e.message));
  w.on('status', (s) => {
    const st = s.stats || {};
    if (s.running && st.rounds && st.rounds !== lastRound && st.rounds % 10 === 0) {
      lastRound = st.rounds;
      logLine('info', '状态: 第 ' + st.rounds + ' 轮 | 上轮 ' + st.lastMs + 'ms | 间隔 ' + st.pollIntervalMs + 'ms | 有名额 ' + st.available + ' | 已抢 ' + st.grabbed + ' | 错误 ' + st.errors);
    }
  });
  w.on('session-expired', () => {
    logLine('err', '会话已过期，请重新运行 login 后再次开启蹲课');
  });
  logLine('sys', '正在蹲课（Ctrl+C 退出）…' + (cfg.dryRun ? ' [演练模式]' : ''));
  w.start();
  process.on('SIGINT', () => { w.stop('用户中断'); process.exit(0); });
}

async function cmdCheck() {
  const cfg = loadConfig();
  const client = newClient(cfg, true);
  const r = await listCourses(client, cfg, {});
  if (!r.ok) { logLine('err', r.sessionExpired ? '会话已过期，请重新登录' : ('查询失败: ' + r.error)); process.exitCode = 1; return; }
  console.log('共 ' + r.courses.length + ' 门课程');
  const byCat = {};
  r.courses.forEach((c) => { const k = c.category || '未分类'; byCat[k] = (byCat[k] || 0) + 1; });
  Object.keys(byCat).sort().forEach((k) => console.log('  ' + k + ': ' + byCat[k] + ' 门'));
  const list = loadWatchlist();
  if (list.length) {
    console.log('');
    console.log('蹲课清单状态:');
    const byId = new Map(r.courses.map((c) => [c.id, c]));
    const byCode = new Map(r.courses.map((c) => [c.code, c]));
    list.forEach((t) => {
      const c = byId.get(t.id) || byCode.get(t.code);
      const remain = c ? (c.remain === null ? '未知' : c.remain) : '不在列表(可能已满或已移除)';
      console.log('  ' + t.name + ' [' + t.code + ']  余量: ' + remain);
    });
  }
}

async function cmdDump() {
  const cfg = loadConfig();
  const client = newClient(cfg, true);
  const r = await listCourses(client, cfg, {});
  ensureDir(DUMP_DIR);
  const file = path.join(DUMP_DIR, 'list-' + Date.now() + '.json');
  const payload = { at: new Date().toISOString(), endpoint: r.endpoint, ok: r.ok, error: r.error, normalized: r.courses || [], raw: r.raw || [] };
  writeJson(file, payload);
  logLine('sys', '已导出到 ' + file);
  if (r.raw && r.raw[0]) {
    console.log('原始字段: ' + Object.keys(r.raw[0]).join(', '));
  } else {
    logLine('warn', '没有拿到任何课程行，请检查登录状态或接口地址');
  }
}

async function main() {
  if (cmd === 'login') return cmdLogin();
  if (cmd === 'history' || cmd === 'hist') return cmdHistory();
  if (cmd === 'whoami' || cmd === 'who') return cmdWhoami();
  if (cmd === 'capture' || cmd === 'snap') return cmdCapture();
  if (cmd === 'schedule' || cmd === 'sched') return cmdSchedule();
  if (cmd === 'sso-login' || cmd === 'sso') return cmdSsoLogin();
  if (cmd === 'sms-login' || cmd === 'sms') return cmdSmsLogin();
  if (cmd === 'mail') return cmdMail();
  if (cmd === 'mail-test') return cmdMailTest();
  if (cmd === 'list' || cmd === 'ls') return cmdList();
  if (cmd === 'pick' || cmd === 'add') return cmdPick();
  if (cmd === 'picks') return cmdPicks();
  if (cmd === 'watch') return cmdWatch();
  if (cmd === 'check') return cmdCheck();
  if (cmd === 'dump') return cmdDump();
  if (cmd === 'logout') { clearSession(); logLine('sys', '本地会话已清除'); return; }
  if (cmd === 'ui' || cmd === 'web') {
    const port = flag('port', null);
    await startUi({ port: port ? Number(port) : undefined });
    return;
  }
  if (cmd !== 'help' && cmd !== '--help' && cmd !== '-h' && cmd !== '--version') {
    console.log('未知命令: ' + cmd);
    console.log('');
  }
  console.log('SZTU 公选课蹲课系统');
  console.log('用法:');
  console.log('  node src/cli.mjs ui                  启动网页控制台(推荐)');
  console.log('  node src/cli.mjs sso-login           终端登录：学校统一认证账号密码(推荐)');
  console.log('  node src/cli.mjs login               终端登录：教务系统自带登录页(图形验证码)');
  console.log('  node src/cli.mjs sms-login           终端登录：手机验证码(本校未开通，仅作检测)');
  console.log('  node src/cli.mjs mail --host smtp.qq.com --port 465 --ssl --user u --pass p --to t --enable');
  console.log('  node src/cli.mjs mail-test           发送一封测试邮件');
  console.log('  node src/cli.mjs mail                查看当前邮件配置');
  console.log('  node src/cli.mjs list [--avail] [--type ggxxk|bxqjhxk]');
  console.log('                                       列课程: ggxxk=公选课, bxqjhxk=计划选课');
  console.log('  node src/cli.mjs pick 3,7,9          把编号对应课程加入蹲课清单');
  console.log('  node src/cli.mjs pick cat:艺术类     按课程类别整类加入');
  console.log('  node src/cli.mjs pick match:音乐     按关键字加入');
  console.log('  node src/cli.mjs picks               查看蹲课清单');
  console.log('  node src/cli.mjs check               查看课程/清单当前余量');
  console.log('  node src/cli.mjs watch [--interval 800] [--dry]   后台蹲课');
  console.log('  node src/cli.mjs history list                    查看课程历史快照');
  console.log('  node src/cli.mjs history import [--file xxx.json] 把已有的课程JSON导入历史');
  console.log('  node src/cli.mjs whoami              核验当前登录的是谁（读学生首页姓名）');
  console.log('  node src/cli.mjs capture [--type ggxxk,bxqjhxk]   立即抓取并存快照');
  console.log('  node src/cli.mjs schedule list                    查看定时任务');
  console.log('  node src/cli.mjs schedule add --when "09:00" [--types ggxxk,bxqjhxk] [--watch] [--name 名称]');
  console.log('  node src/cli.mjs schedule rm <id>                 删除定时任务');
  console.log('  node src/cli.mjs schedule run                     终端里跑调度守护进程');
  console.log('  node src/cli.mjs dump                导出原始接口数据(排错用)');
  console.log('  node src/cli.mjs logout              清除本地会话');
}

main().catch((e) => { logLine('err', e && e.stack ? e.stack : String(e)); process.exitCode = 1; });
