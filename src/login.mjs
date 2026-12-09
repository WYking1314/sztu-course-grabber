import { encodeInp, buildEncoded } from './b64.mjs';
import { isLoginPage } from './util.mjs';

export { encodeInp, buildEncoded, isLoginPage };

function capUrl(cfg) {
  return cfg.endpoints.captcha || '/jsxsd/verifycode.servlet';
}

export async function openLoginSession(client, cfg, opts = {}) {
  if (!opts.keepCookies) client.clearCookies();
  await client.get(cfg.endpoints.home || '/jsxsd/');
  const res = await client.get(capUrl(cfg), {
    query: { t: Date.now() + '' + Math.floor(Math.random() * 1000000) },
    headers: { Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' },
  });
  return { buffer: res.buffer, contentType: res.headers['content-type'] || 'image/jpeg' };
}

export async function doLogin(client, cfg, account, password, code) {
  if (!account) return { ok: false, error: 'input', message: '请输入账号' };
  if (!password) return { ok: false, error: 'input', message: '请输入密码' };
  if (!code) return { ok: false, error: 'input', message: '请输入验证码' };
  const form = {
    loginMethod: 'LoginToXk',
    userAccount: account,
    userPassword: '',
    RANDOMCODE: code,
    encoded: buildEncoded(account, password),
  };
  const res = await client.post(cfg.endpoints.login || '/jsxsd/xk/LoginToXk', {
    form,
    headers: {
      Referer: cfg.baseUrl + (cfg.endpoints.home || '/jsxsd/'),
      Origin: cfg.baseUrl,
      'Upgrade-Insecure-Requests': '1',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    },
  });
  const text = res.text || '';
  if (/\u9a8c\u8bc1\u7801\u9519\u8bef|\u9a8c\u8bc1\u7801\u4e0d\u6b63\u786e|\u8bf7\u8f93\u5165\u9a8c\u8bc1\u7801/.test(text)) {
    return { ok: false, error: 'captcha', message: '验证码错误，请重新输入' };
  }
  if (/\u7528\u6237\u540d\u6216\u5bc6\u7801\u9519\u8bef|\u5bc6\u7801\u9519\u8bef|\u7528\u6237\u4e0d\u5b58\u5728|\u8d26\u53f7\u4e0d\u5b58\u5728|\u7528\u6237\u540d\u4e0d\u5b58\u5728/.test(text)) {
    return { ok: false, error: 'credentials', message: '账号或密码错误' };
  }
  if (isLoginPage(text)) {
    const m = text.match(/id="showMsg"[^>]*>([^<]*)/);
    const msg = m && m[1] ? m[1].trim() : '';
    return { ok: false, error: 'unknown', message: msg || '登录失败，请重试' };
  }
  const ok = await verifySession(client, cfg);
  if (ok) return { ok: true, message: '登录成功' };
  return { ok: false, error: 'verify', message: '登录响应异常，未能进入系统' };
}

function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

// 从受保护的学生首页里读出「当前登录的是谁」，用来证明会话真的有效
export async function fetchIdentity(client, cfg) {
  const res = await client.get('/jsxsd/framework/xsMain.jsp', { redirects: 3 });
  const t = res.text || '';
  if (isLoginPage(t)) return { ok: false, sessionExpired: true, name: '', role: '' };
  let name = '';
  let role = '';
  const m = t.match(/<div class="userInfo">[\s\S]*?<p[^>]*>([\s\S]{1,40}?)<\/p>[\s\S]*?<span[^>]*>([^<]{1,20})<\/span>/);
  if (m) { name = stripTags(m[1]); role = stripTags(m[2]); }
  if (!name) {
    const m2 = t.match(/<div class="edu-user">[\s\S]{0,1500}?<p[^>]*>([\s\S]{1,40}?)<\/p>/);
    if (m2) name = stripTags(m2[1]);
  }
  return { ok: !!name, name: name, role: role, pageLen: t.length };
}

export async function verifySession(client, cfg) {
  try {
    const entry = cfg.endpoints.entry || '/jsxsd/xsxkkc/comeInGgxxkxk';
    const res = await client.get(entry, { redirects: 3 });
    return !isLoginPage(res.text);
  } catch (e) {
    return false;
  }
}

export default { openLoginSession, doLogin, verifySession, isLoginPage, encodeInp, buildEncoded };
