import { verifySession } from './login.mjs';
import { desEncryptBase64 } from './des.mjs';

export const SSO_ORIGIN = 'https://auth.sztu.edu.cn';
export const SSO_BASE = '/idp';
export const SMS_AUTH_CLASS = 'urn_oasis_names_tc_SAML_2.0_ac_classes_SMSUsernamePassword';
export const PASSWORD_AUTH_CLASS = 'urn_oasis_names_tc_SAML_2.0_ac_classes_BAMUsernamePassword';
export const DES_KEY_TEXT = 'PassB01Il71';
// 登录页里 j_checkcode 输入框的默认值就是「验证码」，浏览器 serialize() 时会把它一起提交。
// 服务端要求这个字段存在且非空，否则会直接回「验证码为空」而根本不去校验短信码。
export const CHECKCODE_PLACEHOLDER = '验证码';
export const SSO_KAPTCHA_URL = SSO_ORIGIN + SSO_BASE + '/Kaptcha.jpg';

const I18N = {
  'I18NMessage.sendSMSCheckCodeSuccessmsg': '短信验证码已发送，请查看手机',
  'I18NMessage.invalidUserErrormsg': '用户不存在，或该账号未绑定手机号',
  'I18NMessage.usernameNullmsg': '请输入学号',
  'I18NMessage.passwordNullmsg': '请输入密码',
  'I18NMessage.passwordErrormsg': '密码错误',
  'I18NMessage.loginFailmsg': '登录失败',
  'I18NMessage.accountLockedmsg': '账号已被锁定',
  'I18NMessage.checkcodeErrormsg': '图形验证码错误',
  'I18NMessage.smsCheckCodeErrormsg': '短信验证码错误',
  'I18NMessage.smsCheckCodeExpiredmsg': '短信验证码已过期，请重新发送',
  'I18NMessage.sendSMSCheckCodeFailmsg': '验证码发送失败，请稍后重试',
  'I18NMessage.sendSMSCheckCodeFrequentlymsg': '发送过于频繁，请稍后再试',
  'I18NMessage.phoneIsNullmsg': '该账号未绑定手机号',
  'I18NMessage.userLockedmsg': '账号已被锁定，请联系管理员',
};

export function i18nMessage(key, fallback) {
  if (!key) return fallback || '';
  if (I18N[key]) return I18N[key];
  return String(key);
}

export function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractIdpError(html) {
  const raw = String(html || '');
  const el = raw.match(/id="[^"]*(?:error|Error)DivMsg"[^>]*>([\s\S]{0,200}?)</);
  if (el && el[1]) {
    const t = stripHtml(el[1]);
    if (t) return t;
  }
  const text = stripHtml(html);
  if (!text) return '';
  const patterns = [
    /(?:图形)?验证码[^。，,]{0,24}(?:错误|不正确|已失效|已过期|失效)/,
    /(用户名或密码错误|密码错误|用户不存在|账号不存在|账号已被锁定|账号已锁定|用户已锁定)/,
    /(登录失败[^。]{0,50})/,
    /(请输入[^。]{0,20}验证码)/,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[0];
  }
  if (/当前界面遇到了一些问题/.test(text)) return '统一认证返回错误页：账号或密码/验证码可能不正确';
  return '';
}

// 认证方式与认证链代码：标签栏里 switchAuthTab('<方法号>','<chainCode>')
export function extractChainCodes(page) {
  const out = {};
  const barStart = page.indexOf('id="tabBarIds"');
  const scope = barStart === -1 ? page : page.slice(barStart, page.indexOf('</ul>', barStart));
  const re = /switchAuthTab\('(\d+)','([^']+)'\)/g;
  let m;
  while ((m = re.exec(scope)) !== null) out[m[1]] = m[2];
  return out;
}

export function extractEnabledMethods(page) {
  return Object.keys(extractChainCodes(page));
}

// 门户(home)那条认证链开通了短信；jwxt 自己那条只有用户名密码。
// 统一认证会话是全局的，在门户登录成功后 jwxt 再走一次单点即可。
export const DEFAULT_PORTAL_URL = 'https://home.sztu.edu.cn/bmportal/index.portal';

export function normalizeEntryUrl(cfg, entry) {
  const e = entry || cfg.ssoEntry || 'portal';
  if (e === 'portal') return cfg.portalUrl || DEFAULT_PORTAL_URL;
  if (e === 'jwxt') return (cfg.baseUrl || 'https://jwxt.sztu.edu.cn') + '/Logon.do?method=logonSSOszjsdx';
  return String(e);
}

export async function beginSsoSession(client, cfg, opts) {
  const entryUrl = normalizeEntryUrl(cfg, opts && opts.entry);
  const res = await client.get(entryUrl, { redirects: 10 });
  const page = res.text || '';
  const finalUrl = res.url || '';
  const entityId = (finalUrl.match(/entityId=([^&]+)/) || [])[1] || '';
  const onIdp = finalUrl.indexOf('auth.sztu.edu.cn') !== -1;
  const chainCodes = extractChainCodes(page);
  const methods = Object.keys(chainCodes);
  return {
    ok: onIdp,
    entryUrl: entryUrl,
    url: finalUrl,
    entityId: entityId,
    page: page,
    chainCodes: chainCodes,
    chainCode: chainCodes['1'] || '',
    smsChainCode: chainCodes['4'] || '',
    authMethods: methods,
    passwordLoginEnabled: !!chainCodes['1'],
    smsLoginEnabled: !!chainCodes['4'],
    authnUrl: SSO_ORIGIN + SSO_BASE + '/AuthnEngine?currentAuth=' + SMS_AUTH_CLASS,
    passwordAuthnUrl: SSO_ORIGIN + SSO_BASE + '/AuthnEngine?currentAuth=' + PASSWORD_AUTH_CLASS,
    actionUrl: SSO_ORIGIN + SSO_BASE + '/authcenter/ActionAuthChain',
    sendUrl: SSO_ORIGIN + SSO_BASE + '/sendSMSCheckCode.do',
    verCodeUrl: SSO_ORIGIN + SSO_BASE + '/displayVerificationCode.do',
    referer: SSO_ORIGIN + SSO_BASE + '/authcenter/ActionAuthChain?entityId=' + (entityId || 'jiaowu'),
    needsCaptcha: /id="yzm1Bar"[^>]*style="display:\s*block/.test(page),
  };
}

// 统一认证已登录后，再走一次 jwxt 的单点入口把教务系统会话带回来
export async function ensureJwxtSession(client, cfg, onHop) {
  let ok = await verifySession(client, cfg);
  if (ok) return true;
  try {
    await client.get((cfg.baseUrl || 'https://jwxt.sztu.edu.cn') + '/Logon.do?method=logonSSOszjsdx', {
      redirects: 12,
      onHop: onHop || undefined,
    });
  } catch (e) { /* ignore */ }
  ok = await verifySession(client, cfg);
  if (!ok) {
    await new Promise((r) => setTimeout(r, 900));
    ok = await verifySession(client, cfg);
  }
  return ok;
}

export async function fetchIdpCaptcha(client) {
  const res = await client.get(SSO_KAPTCHA_URL, {
    query: { dt: Date.now() },
    headers: {
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      Referer: SSO_ORIGIN + SSO_BASE + '/authcenter/ActionAuthChain?entityId=jiaowu',
    },
  });
  return { buffer: res.buffer, contentType: res.headers['content-type'] || 'image/jpeg' };
}

export async function checkCaptchaRequired(client, cfg, username, state, authMethodId) {
  const st = state || (await beginSsoSession(client, cfg));
  try {
    const res = await client.post(st.verCodeUrl, {
      form: {
        j_username: username,
        j_authMethodID: String(authMethodId || '1'),
        spAuthChainCode: cfg.ssoChainCode || '',
      },
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: '*/*', Referer: st.referer },
    });
    const t = (res.text || '').trim();
    return { required: t === 'true', raw: t.slice(0, 80) };
  } catch (e) {
    return { required: false, error: e.message };
  }
}

async function runAuth(client, cfg, st, form, authnUrl, opts, push) {
  const trace = [];
  const emit = (step, info) => {
    trace.push(Object.assign({ step: step }, info));
    if (push) push(step, info);
  };

  // 把实际提交的字段记进日志（密码是 DES 密文，不外泄；短信码本来就要排错）
  const safeForm = Object.assign({}, form);
  if (safeForm.j_password) safeForm.j_password = '<DES密文 ' + String(safeForm.j_password).length + ' 字符>';
  emit('提交表单', { form: JSON.stringify(safeForm) });

  let pre = null;
  try {
    const r1 = await client.post(st.actionUrl, {
      form: form,
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: '*/*', Referer: st.referer },
    });
    const t1 = (r1.text || '').trim();
    emit('ActionAuthChain', { status: r1.status, url: r1.url, snippet: t1.slice(0, 1200) });
    if (t1.charAt(0) === '{') {
      try { pre = JSON.parse(t1); } catch (e) { pre = null; }
    }
  } catch (e) {
    emit('ActionAuthChain', { error: e.message });
  }

  if (pre && String(pre.loginFailed) === 'true') {
    const wantsCaptcha = !!(pre.checkcodeInputID || pre.popViewException);
    if (wantsCaptcha && !opts.captcha) {
      return {
        ok: false, stage: 'captcha', needsCaptcha: true, trace: trace, raw: pre,
        message: '学校要求输入图形验证码，请输入图片中的字符后再次点击登录',
      };
    }
    return {
      ok: false, stage: 'precheck', trace: trace, raw: pre,
      message: i18nMessage(pre.authnErrorTip || pre.authnInfo || pre.message, opts.failHint || '登录失败：账号或密码不正确'),
    };
  }

  let r2;
  try {
    r2 = await client.post(authnUrl, {
      form: form,
      redirects: 12,
      onHop: (h) => emit('跳转 ' + h.hop, {
        status: h.status,
        url: String(h.url).slice(0, 150),
        location: h.location ? String(h.location).slice(0, 150) : null,
      }),
      headers: {
        Referer: st.referer,
        Origin: SSO_ORIGIN,
        'Upgrade-Insecure-Requests': '1',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      },
    });
  } catch (e) {
    return { ok: false, stage: 'authn', message: '提交登录失败: ' + e.message, trace: trace };
  }
  const landed = r2.url || '';
  const html = r2.text || '';
  emit('AuthnEngine', { status: r2.status, url: landed, snippet: html.slice(0, 1200) });

  const wentToJwxt = landed.indexOf('jwxt.sztu.edu.cn') !== -1;
  const stillIdp = landed.indexOf('auth.sztu.edu.cn') !== -1;
  if (!wentToJwxt && stillIdp && /id="loginForm"|authen\d*Form|tabCon/.test(html)) {
    return {
      ok: false, stage: 'authn', trace: trace, landed: landed,
      message: extractIdpError(html) || '登录未完成（可能账号或密码不正确）',
      needsCaptcha: /yzm1Bar[^>]*style="display:\s*block/.test(html),
    };
  }

  emit('回跳教务系统', { url: landed });
  const ok = await ensureJwxtSession(client, cfg, (h) => emit('jwxt跳转 ' + h.hop, {
    status: h.status,
    url: String(h.url).slice(0, 150),
  }));
  emit('verifySession', { ok: ok, landed: landed });
  if (ok) return { ok: true, message: '登录成功', trace: trace };
  return {
    ok: false, stage: 'verify', trace: trace, landed: landed,
    message: '统一认证似乎已通过，但教务系统会话校验失败（可能跳转被中断）',
  };
}

function makePush(opts) {
  return (step, info) => {
    if (opts.onTrace) { try { opts.onTrace(step, info); } catch (e) { /* ignore */ } }
  };
}

export async function submitPasswordLogin(client, cfg, opts) {
  const username = String(opts.username || '').trim();
  const password = String(opts.password || '');
  if (!username) return { ok: false, message: '请输入学号' };
  if (!password) return { ok: false, message: '请输入密码' };

  let st = opts.state;
  if (!st || !st.ok) st = await beginSsoSession(client, cfg);
  if (!st.ok) return { ok: false, message: '无法连接学校统一认证，请检查校园网/VPN' };
  if (!st.passwordLoginEnabled) {
    return { ok: false, message: '学校统一认证未启用「用户名密码」登录方式', trace: [], authMethods: st.authMethods };
  }

  // 先问一下服务端要不要图形验证码，避免白发一次
  if (!opts.captcha) {
    const need = await checkCaptchaRequired(client, cfg, username, st, '1');
    if (need.required) {
      return { ok: false, stage: 'captcha', needsCaptcha: true, trace: [], message: '学校要求输入图形验证码，请输入图片中的字符' };
    }
  }

  const form = {
    j_username: username,
    j_password: desEncryptBase64(password, DES_KEY_TEXT),
    op: 'login',
    spAuthChainCode: cfg.ssoChainCode || st.chainCodes['1'] || '',
  };
  form.j_checkcode = opts.captcha ? String(opts.captcha).trim() : CHECKCODE_PLACEHOLDER;
  const res = await runAuth(client, cfg, st, form, st.passwordAuthnUrl, Object.assign({}, opts, { failHint: '登录失败：账号或密码不正确' }), makePush(opts));
  res.authMethods = st.authMethods;
  return res;
}

export async function sendSmsCode(client, cfg, username, state) {
  const uname = String(username || '').trim();
  if (!uname) return { ok: false, message: '请输入学号' };
  const st = state || (await beginSsoSession(client, cfg));
  if (!st.smsLoginEnabled) {
    return { ok: false, message: '学校统一认证未启用短信登录（发送接口可用，但登录一定失败）' };
  }
  let res;
  try {
    res = await client.post(st.sendUrl, {
      form: { j_username: uname, authenFlag: '' },
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json, text/javascript, */*; q=0.01', Referer: st.referer },
    });
  } catch (e) {
    return { ok: false, message: '发送验证码请求失败: ' + e.message };
  }
  const text = (res.text || '').trim();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!data || typeof data !== 'object') return { ok: false, message: '发送验证码失败: ' + (text.slice(0, 120) || '响应为空') };
  // 浏览器判定成功的依据是 message，而不是 flag
  const good = data.flag === true || data.flag === 'true' || data.message === 'I18NMessage.sendSMSCheckCodeSuccessmsg';
  return {
    ok: good,
    message: good ? i18nMessage(data.message, '短信验证码已发送') : i18nMessage(data.message, '发送验证码失败'),
    validTime: data.validTime,
    raw: data,
  };
}

export async function submitSmsLogin(client, cfg, opts) {
  const username = String(opts.username || '').trim();
  const code = String(opts.code || '').trim();
  if (!username) return { ok: false, message: '请输入学号' };
  if (!/^[0-9]{4,8}$/.test(code)) return { ok: false, message: '请输入收到的短信验证码（数字）' };
  let st = opts.state;
  if (!st || !st.ok) st = await beginSsoSession(client, cfg);
  if (!st.ok) return { ok: false, message: '无法连接学校统一认证，请检查校园网/VPN' };
  if (!st.smsLoginEnabled) {
    return { ok: false, message: '学校统一认证未启用短信登录方式（authMethods=' + st.authMethods.join(',') + '），该方式一定失败，请改用账号密码登录' };
  }
  // 短信不是门户的默认方式，必须带上方法 4 的认证链代码
  const form = {
    j_username: username,
    sms_checkcode: code,
    op: 'login',
    spAuthChainCode: st.smsChainCode || st.chainCodes['4'] || cfg.ssoChainCode || '',
  };
  form.j_checkcode = opts.captcha ? String(opts.captcha).trim() : CHECKCODE_PLACEHOLDER;
  return runAuth(client, cfg, st, form, st.authnUrl, Object.assign({}, opts, { failHint: '登录失败：短信验证码不正确或已失效' }), makePush(opts));
}

export default {
  beginSsoSession, ensureJwxtSession, fetchIdpCaptcha, checkCaptchaRequired, submitPasswordLogin,
  sendSmsCode, submitSmsLogin, extractIdpError, extractEnabledMethods, extractChainCodes,
  normalizeEntryUrl, i18nMessage, DEFAULT_PORTAL_URL,
};
