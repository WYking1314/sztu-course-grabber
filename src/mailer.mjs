import net from 'node:net';
import tls from 'node:tls';

function b64utf8(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }
function encodeHeader(s) { return '=?UTF-8?B?' + b64utf8(s) + '?='; }
function wrap76(s) {
  const out = [];
  for (let i = 0; i < s.length; i += 76) out.push(s.slice(i, i + 76));
  return out.join('\r\n');
}

class SmtpSession {
  constructor(timeoutMs) {
    this.timeoutMs = timeoutMs || 25000;
    this.socket = null;
    this.buffer = '';
    this.waiters = [];
    this.closed = false;
    this.error = null;
  }

  setSocket(socket) {
    this.socket = socket;
    this.buffer = '';
    this.waiters = [];
    this.closed = false;
    this.error = null;
    socket.setEncoding('utf8');
    socket.setTimeout(this.timeoutMs);
    socket.on('data', (c) => { this.buffer += c; this.pump(); });
    socket.on('error', (e) => { this.error = e; this.pump(); });
    socket.on('timeout', () => { this.error = new Error('SMTP 连接超时'); try { socket.destroy(); } catch (e2) {} this.pump(); });
    socket.on('close', () => { this.closed = true; this.pump(); });
  }

  pump() {
    while (this.waiters.length) {
      const idx = this.buffer.indexOf('\n');
      if (idx !== -1) {
        const line = this.buffer.slice(0, idx + 1);
        this.buffer = this.buffer.slice(idx + 1);
        this.waiters.shift().resolve(line);
        continue;
      }
      if (this.error) { this.waiters.shift().reject(this.error); continue; }
      if (this.closed) { this.waiters.shift().reject(new Error('SMTP 连接已关闭')); continue; }
      break;
    }
  }

  readLine() {
    return new Promise((resolve, reject) => {
      const idx = this.buffer.indexOf('\n');
      if (idx !== -1) {
        const line = this.buffer.slice(0, idx + 1);
        this.buffer = this.buffer.slice(idx + 1);
        resolve(line);
        return;
      }
      if (this.error) { reject(this.error); return; }
      if (this.closed) { reject(new Error('SMTP 连接已关闭')); return; }
      this.waiters.push({ resolve, reject });
    });
  }

  async readResponse() {
    const lines = [];
    for (;;) {
      const raw = await this.readLine();
      const line = raw.replace(/\r?\n$/, '');
      lines.push(line);
      if (line.length < 4 || line.charAt(3) !== '-') break;
    }
    return { code: parseInt(lines[0].slice(0, 3), 10), lines, text: lines.join(' | ') };
  }

  async cmd(line) {
    if (line !== null && line !== undefined) this.socket.write(line + '\r\n');
    return this.readResponse();
  }

  async sendMessage(data) {
    this.socket.write(data);
    return this.readResponse();
  }

  close() {
    try { this.socket.end(); } catch (e) { /* ignore */ }
  }
}

function waitConnect(socket, isTls) {
  return new Promise((resolve, reject) => {
    const ev = isTls ? 'secureConnect' : 'connect';
    const onOk = () => { cleanup(); resolve(); };
    const onErr = (e) => { cleanup(); reject(e); };
    function cleanup() {
      socket.removeListener(ev, onOk);
      socket.removeListener('error', onErr);
    }
    socket.once(ev, onOk);
    socket.once('error', onErr);
  });
}

export function buildMessage(opts) {
  const from = opts.from;
  const to = opts.to;
  const subject = opts.subject || 'SZTU 蹲课通知';
  const text = opts.text || '';
  const headers = [
    'From: ' + encodeHeader('SZTU蹲课助手') + ' <' + from + '>',
    'To: ' + to.join(', '),
    'Subject: ' + encodeHeader(subject),
    'Date: ' + new Date().toUTCString(),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  return headers.join('\r\n') + '\r\n\r\n' + wrap76(b64utf8(text));
}

export async function sendMail(cfg, opts) {
  const e = (cfg && cfg.email) || {};
  const host = e.smtpHost;
  const to = opts.to || e.to;
  if (!host) throw new Error('未配置 SMTP 服务器地址');
  if (!to) throw new Error('未配置收件邮箱');
  const recipients = (Array.isArray(to) ? to : String(to).split(/[,;\s]+/)).filter(Boolean);
  if (!recipients.length) throw new Error('收件邮箱无效');
  const port = Number(e.smtpPort || 465);
  const secure = e.secure === undefined ? port === 465 : !!e.secure;
  const user = e.user || '';
  const pass = e.pass || '';
  const from = e.from || user || ('noreply@' + host);
  const clientName = e.clientName || 'sztu-course-grabber';
  const rejectUnauthorized = e.strictSSL === true;

  const session = new SmtpSession(Number(e.timeoutMs || 25000));
  let socket = secure
    ? tls.connect({ host, port, servername: host, rejectUnauthorized })
    : net.connect({ host, port });
  session.setSocket(socket);
  await waitConnect(socket, secure);

  let r = await session.readResponse();
  if (r.code !== 220) throw new Error('SMTP 连接失败: ' + r.text);

  r = await session.cmd('EHLO ' + clientName);
  if (r.code !== 250) throw new Error('EHLO 失败: ' + r.text);

  if (!secure && /STARTTLS/i.test(r.text)) {
    r = await session.cmd('STARTTLS');
    if (r.code !== 220) throw new Error('STARTTLS 失败: ' + r.text);
    const upgraded = tls.connect({ socket, servername: host, rejectUnauthorized });
    await waitConnect(upgraded, true);
    session.setSocket(upgraded);
    socket = upgraded;
    r = await session.cmd('EHLO ' + clientName);
    if (r.code !== 250) throw new Error('EHLO(TLS) 失败: ' + r.text);
  }

  if (user) {
    const authStart = await session.cmd('AUTH LOGIN');
    if (authStart.code === 334) {
      let rr = await session.cmd(b64utf8(user));
      if (rr.code !== 334) throw new Error('SMTP 用户名被拒绝: ' + rr.text);
      rr = await session.cmd(b64utf8(pass));
      if (rr.code !== 235) throw new Error('SMTP 登录失败（请检查授权码）: ' + rr.text);
    } else if (authStart.code === 235 || authStart.code === 503) {
      // 已认证 / 无需认证
    } else {
      const plain = Buffer.from('\u0000' + user + '\u0000' + pass, 'utf8').toString('base64');
      const rr = await session.cmd('AUTH PLAIN ' + plain);
      if (rr.code !== 235) throw new Error('SMTP 认证失败: ' + rr.text);
    }
  }

  r = await session.cmd('MAIL FROM:<' + from + '>');
  if (r.code !== 250) throw new Error('MAIL FROM 失败: ' + r.text);
  for (const rcpt of recipients) {
    r = await session.cmd('RCPT TO:<' + rcpt + '>');
    if (r.code !== 250 && r.code !== 251) throw new Error('收件人被拒绝: ' + r.text);
  }
  r = await session.cmd('DATA');
  if (r.code !== 354) throw new Error('DATA 失败: ' + r.text);

  const message = buildMessage({ from, to: recipients, subject: opts.subject, text: opts.text });
  const stuffed = message.split('\r\n').map((l) => (l.charAt(0) === '.' ? '.' + l : l)).join('\r\n');
  r = await session.sendMessage(stuffed + '\r\n.\r\n');
  if (r.code !== 250) throw new Error('邮件投递失败: ' + r.text);

  try { await session.cmd('QUIT'); } catch (e2) { /* ignore */ }
  session.close();
  return { ok: true, message: r.text, to: recipients };
}

export async function testMail(cfg, to) {
  return sendMail(cfg, {
    to,
    subject: '【SZTU蹲课助手】邮件通知测试',
    text: [
      '这是一封测试邮件。',
      '',
      '如果你收到了它，说明邮件通知已经配置成功。',
      '当抢课成功时，你会收到同样格式的通知邮件。',
      '',
      '发送时间：' + new Date().toLocaleString('zh-CN', { hour12: false }),
    ].join('\n'),
  });
}

export default { sendMail, testMail, buildMessage };
