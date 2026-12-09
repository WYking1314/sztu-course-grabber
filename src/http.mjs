import https from 'node:https';
import http from 'node:http';
import { URL } from 'node:url';

export const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

export class HttpClient {
  constructor(baseUrl, opts = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.strictSSL = opts.strictSSL === true;
    this.timeout = opts.timeout || 20000;
    this.ua = opts.userAgent || DEFAULT_UA;
    this.cookieJar = new Map();
    this.lastError = null;
    if (opts.cookies) this.importCookies(opts.cookies);
  }

  primaryHost() {
    try { return new URL(this.baseUrl).hostname; } catch (e) { return ''; }
  }

  jarFor(host) {
    if (!this.cookieJar.has(host)) this.cookieJar.set(host, new Map());
    return this.cookieJar.get(host);
  }

  cookieHeaderFor(host) {
    const jar = this.cookieJar.get(host);
    if (!jar || !jar.size) return '';
    const parts = [];
    for (const [k, v] of jar) parts.push(k + '=' + v);
    return parts.join('; ');
  }

  get cookieHeader() {
    return this.cookieHeaderFor(this.primaryHost());
  }

  exportCookies() {
    const out = {};
    for (const [host, jar] of this.cookieJar) {
      if (!jar.size) continue;
      const o = {};
      for (const [k, v] of jar) o[k] = v;
      out[host] = o;
    }
    return out;
  }

  importCookies(obj) {
    if (!obj || typeof obj !== 'object') return;
    const keys = Object.keys(obj);
    if (!keys.length) return;
    const flat = keys.every((k) => typeof obj[k] === 'string');
    if (flat) {
      const jar = this.jarFor(this.primaryHost());
      for (const k of keys) jar.set(k, String(obj[k]));
      return;
    }
    for (const host of keys) {
      const src = obj[host];
      if (!src || typeof src !== 'object') continue;
      const jar = this.jarFor(host);
      for (const k of Object.keys(src)) jar.set(k, String(src[k]));
    }
  }

  clearCookies(host) {
    if (host) { this.cookieJar.delete(host); return; }
    this.cookieJar.clear();
  }

  absorbSetCookie(headers, host) {
    const raw = headers && headers['set-cookie'];
    if (!raw) return;
    const jar = this.jarFor(host);
    const list = Array.isArray(raw) ? raw : [raw];
    for (const line of list) {
      const semi = line.indexOf(';');
      const pair = semi === -1 ? line : line.slice(0, semi);
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = /Expires=Thu,\s*01\s*Jan\s*1970/i.test(line) || /Max-Age=0/i.test(line);
      if (!value || expired) jar.delete(name);
      else jar.set(name, value);
    }
  }

  _buildBody(form, body) {
    if (form) {
      const usp = new URLSearchParams();
      for (const k of Object.keys(form)) {
        const v = form[k];
        if (v === undefined || v === null) continue;
        if (Array.isArray(v)) { for (const item of v) usp.append(k, String(item)); }
        else usp.append(k, String(v));
      }
      return Buffer.from(usp.toString(), 'utf8');
    }
    if (body === undefined || body === null) return null;
    if (Buffer.isBuffer(body)) return body;
    return Buffer.from(String(body), 'utf8');
  }

  _send(url, method, payload, extraHeaders) {
    return new Promise((resolve, reject) => {
      const isHttps = url.protocol === 'https:';
      const mod = isHttps ? https : http;
      const headers = Object.assign({
        'User-Agent': this.ua,
        'Accept': '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      }, extraHeaders || {});
      const cookie = this.cookieHeaderFor(url.hostname);
      if (cookie) headers['Cookie'] = cookie;
      else delete headers['Cookie'];
      if (payload) {
        if (!headers['Content-Type']) headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
        headers['Content-Length'] = String(payload.length);
      }
      const options = { method, headers, timeout: this.timeout };
      if (isHttps) options.rejectUnauthorized = this.strictSSL;
      let done = false;
      let hardTimer = null;
      const finish = (fn, arg) => {
        if (done) return;
        done = true;
        if (hardTimer) clearTimeout(hardTimer);
        fn(arg);
      };
      const req = mod.request(url, options, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => finish(resolve, { status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
        res.on('error', (e) => finish(reject, e));
        res.on('aborted', () => finish(reject, new Error('连接被中断')));
      });
      req.on('error', (e) => finish(reject, e));
      req.on('timeout', () => { try { req.destroy(new Error('请求超时')); } catch (e) { /* ignore */ } });
      // 绝对超时：即使服务端一直不结束响应体，也不会无限挂起
      hardTimer = setTimeout(() => {
        try { req.destroy(new Error('请求超时(' + this.timeout + 'ms)')); } catch (e) { /* ignore */ }
      }, this.timeout);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async request(pathname, opts = {}) {
    const method0 = String(opts.method || 'GET').toUpperCase();
    const redirects = opts.redirects === undefined ? 5 : opts.redirects;
    const headers = Object.assign({}, opts.headers || {});
    let url = new URL(pathname.startsWith('http') ? pathname : this.baseUrl + pathname);
    if (opts.query) {
      for (const k of Object.keys(opts.query)) {
        const v = opts.query[k];
        if (v === undefined || v === null) continue;
        url.searchParams.set(k, String(v));
      }
    }
    if (!headers['Referer'] && !headers['referer']) headers['Referer'] = this.baseUrl + '/jsxsd/';
    let method = method0;
    let payload = this._buildBody(opts.form, opts.body);
    for (let hop = 0; hop <= redirects; hop++) {
      const res = await this._send(url, method, payload, headers);
      this.absorbSetCookie(res.headers, url.hostname);
      const loc = res.headers['location'];
      const st = res.status;
      if (opts.onHop) {
        try { opts.onHop({ hop: hop, url: url.toString(), status: st, location: loc || null }); } catch (e) { /* ignore */ }
      }
      if (loc && (st === 301 || st === 302 || st === 303 || st === 307 || st === 308)) {
        if (st === 303 || ((st === 301 || st === 302) && method === 'POST')) {
          method = 'GET';
          payload = null;
          delete headers['Content-Type'];
          delete headers['Content-Length'];
        }
        url = new URL(loc, url);
        continue;
      }
      return {
        status: st,
        headers: res.headers,
        buffer: res.buffer,
        text: res.buffer.toString('utf8'),
        url: url.toString(),
      };
    }
    throw new Error('重定向次数过多');
  }

  async get(pathname, opts = {}) { return this.request(pathname, Object.assign({}, opts, { method: 'GET' })); }
  async post(pathname, opts = {}) { return this.request(pathname, Object.assign({}, opts, { method: 'POST' })); }
}

export default HttpClient;
