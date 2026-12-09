import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LOG_DIR, ensureDir } from './store.mjs';
import { sendMail } from './mailer.mjs';

const LEVELS = {
  info: { tag: 'INFO', color: '\u001b[36m' },
  ok:   { tag: ' OK ', color: '\u001b[32m' },
  good: { tag: ' OK ', color: '\u001b[32m' },
  warn: { tag: 'WARN', color: '\u001b[33m' },
  err:  { tag: 'ERR ', color: '\u001b[31m' },
  sys:  { tag: 'SYS ', color: '\u001b[35m' },
  debug:{ tag: 'DBG ', color: '\u001b[37m' },
};

// ---- 日志同时写入文件，终端关了也不会丢 ----
let logFd = null;
let logTried = false;
let logPath = null;

export function getLogPath() {
  return logPath || path.join(LOG_DIR, 'latest.log');
}

function ensureLog() {
  if (logFd !== null || logTried) return;
  logTried = true;
  try {
    ensureDir(LOG_DIR);
    logPath = path.join(LOG_DIR, 'latest.log');
    logFd = fs.openSync(logPath, 'w');
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    fs.writeSync(logFd, '==== SZTU 蹲课系统日志  ' + stamp + '  (pid ' + process.pid + ') ====\n');
  } catch (e) {
    logFd = null;
  }
}

export function initFileLog() { ensureLog(); }

export function nowTime() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

export function logLine(level, message) {
  const meta = LEVELS[level] || LEVELS.info;
  const line = '[' + nowTime() + '][' + meta.tag + '] ' + message;
  const useColor = process.stdout && process.stdout.isTTY;
  if (useColor) console.log(meta.color + line + '\u001b[0m');
  else console.log(line);
  ensureLog();
  if (logFd !== null) {
    try { fs.writeSync(logFd, line + '\n'); } catch (e) { /* ignore */ }
  }
  return line;
}

let soundBusy = false;

export function playAlert(fast) {
  if (soundBusy) return;
  soundBusy = true;
  setTimeout(() => { soundBusy = false; }, 1500);
  try { process.stdout.write('\u0007'); } catch (e) { /* ignore */ }
  try {
    const script = fast
      ? '[System.Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Milliseconds 150; [System.Media.SystemSounds]::Asterisk.Play()'
      : '[System.Media.SystemSounds]::Exclamation.Play()';
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore', detached: true, windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  } catch (e) { /* ignore */ }
}

export async function sendWebhook(cfg, payload) {
  const url = cfg && cfg.notify ? cfg.notify.webhookUrl : '';
  if (!url) return { ok: false, skipped: true };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function buildMailText(message, detail) {
  const lines = [];
  lines.push('SZTU 公选课蹲课通知');
  lines.push('========================');
  lines.push('');
  lines.push(message);
  if (detail && detail.course) {
    const c = detail.course;
    lines.push('');
    lines.push('课程名称：' + (c.name || ''));
    lines.push('课程号：' + (c.code || ''));
    lines.push('课程类别：' + (c.category || ''));
    lines.push('上课教师：' + (c.teacher || ''));
    lines.push('上课时间：' + (c.time || ''));
    lines.push('上课地点：' + (c.place || ''));
    lines.push('剩余名额：' + (c.remain === null || c.remain === undefined ? '未知' : c.remain));
  }
  lines.push('');
  lines.push('时间：' + new Date().toLocaleString('zh-CN', { hour12: false }));
  lines.push('');
  lines.push('请登录教务系统确认选课结果。');
  return lines.join('\n');
}

export async function sendEmailNotice(cfg, level, message, detail) {
  const ec = cfg && cfg.email;
  if (!ec || !ec.enabled || !ec.smtpHost || !ec.to) return { ok: false, skipped: true };
  const isGood = level === 'good' || level === 'ok';
  if (!isGood && !ec.notifyOnError) return { ok: false, skipped: true };
  const courseName = detail && detail.course ? detail.course.name : '';
  const subject = isGood
    ? '【抢到课程】' + courseName + '  ' + (detail && detail.course ? detail.course.code : '')
    : '【蹲课提醒】' + String(message).slice(0, 40);
  try {
    const r = await sendMail(cfg, { subject: subject, text: buildMailText(message, detail) });
    logLine('sys', '邮件通知已发送 -> ' + (Array.isArray(r.to) ? r.to.join(',') : ec.to));
    return r;
  } catch (e) {
    logLine('warn', '邮件发送失败: ' + e.message);
    return { ok: false, error: e.message };
  }
}

export async function notify(cfg, level, message, detail) {
  logLine(level, message);
  const jobs = [];
  if (level === 'good' || level === 'ok') {
    if (!cfg || !cfg.notify || cfg.notify.sound !== false) playAlert(true);
    jobs.push(sendWebhook(cfg, { level: level, message: message, time: new Date().toISOString() }));
    jobs.push(sendEmailNotice(cfg, level, message, detail));
  } else if (level === 'err') {
    if (cfg && cfg.notify && cfg.notify.sound) playAlert(false);
    jobs.push(sendWebhook(cfg, { level: level, message: message, time: new Date().toISOString() }));
    jobs.push(sendEmailNotice(cfg, level, message, detail));
  }
  if (jobs.length) {
    try { await Promise.all(jobs); } catch (e) { /* 内部已记录 */ }
  }
  return message;
}

export default { logLine, notify, playAlert, sendWebhook, sendEmailNotice, buildMailText, nowTime, initFileLog, getLogPath };
