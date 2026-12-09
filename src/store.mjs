import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(here, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const LOG_DIR = path.join(DATA_DIR, 'logs');
export const SESSION_FILE = path.join(DATA_DIR, 'session.json');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const WATCH_FILE = path.join(DATA_DIR, 'watchlist.json');
export const CAPTCHA_FILE = path.join(DATA_DIR, 'captcha.jpg');
export const PID_FILE = path.join(DATA_DIR, 'server.pid');
export const DUMP_DIR = path.join(DATA_DIR, 'debug');

export function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
}

export function readJson(file, fallback) {
  try {
    const txt = fs.readFileSync(file, 'utf8');
    if (!txt.trim()) return fallback;
    return JSON.parse(txt);
  } catch (e) {
    return fallback;
  }
}

export function writeJson(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function writeBinary(file, buf) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, buf);
}

export const DEFAULT_CONFIG = {
  baseUrl: 'https://jwxt.sztu.edu.cn',
  account: '',
  strictSSL: false,
  requestTimeoutMs: 15000,
  pollIntervalMs: 1000,
  minIntervalMs: 300,
  jitterRatio: 0.15,
  maxConcurrentEnroll: 3,
  listPageSize: 999,
  uiPort: 8787,
  autoOpenBrowser: true,
  dryRun: false,
  savePassword: false,
  password: '',
  endpoints: {
    home: '/jsxsd/',
    captcha: '/jsxsd/verifycode.servlet',
    login: '/jsxsd/xk/LoginToXk',
    entry: '/jsxsd/xsxkkc/comeInGgxxkxk',
    list: '/jsxsd/xsxkkc/xsxkGgxxkxk',
    enroll: '/jsxsd/xsxkkc/ggxxkxkOper',
  },
  listExtraQuery: { sfym: 'false', sfct: 'false', sfxx: 'true', szjylb: '', skls: '', skxq: '', skjc: '' },
  notify: {
    sound: true,
    desktop: true,
    webhookUrl: '',
  },
  loginMethod: 'sms',
  selectionType: 'ggxxk',
  roundId: '',
  ssoEntry: 'portal',
  portalUrl: 'https://home.sztu.edu.cn/bmportal/index.portal',
  ssoChainCode: '',
  email: {
    enabled: false,
    smtpHost: '',
    smtpPort: 465,
    secure: true,
    user: '',
    pass: '',
    from: '',
    to: '',
    strictSSL: false,
    notifyOnError: false,
    timeoutMs: 25000,
  },
};

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object') return base;
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const k of Object.keys(extra)) {
    const bv = out[k];
    const ev = extra[k];
    if (bv && ev && typeof bv === 'object' && typeof ev === 'object' && !Array.isArray(bv)) {
      out[k] = deepMerge(bv, ev);
    } else if (ev !== undefined) {
      out[k] = ev;
    }
  }
  return out;
}

export function loadConfig() {
  const user = readJson(CONFIG_FILE, {});
  const cfg = deepMerge(DEFAULT_CONFIG, user);
  if (!cfg.baseUrl) cfg.baseUrl = DEFAULT_CONFIG.baseUrl;
  cfg.baseUrl = String(cfg.baseUrl).replace(/\/+$/, '');
  return cfg;
}

export function saveConfig(patch) {
  const user = readJson(CONFIG_FILE, {});
  const merged = deepMerge(user, patch || {});
  writeJson(CONFIG_FILE, merged);
  return loadConfig();
}

export function loadSession() {
  return readJson(SESSION_FILE, null);
}

export function saveSession(session) {
  writeJson(SESSION_FILE, session);
}

export function clearSession() {
  try { fs.unlinkSync(SESSION_FILE); } catch (e) { /* ignore */ }
}

export function loadWatchlist() {
  return readJson(WATCH_FILE, []);
}

export function saveWatchlist(list) {
  writeJson(WATCH_FILE, list || []);
}
