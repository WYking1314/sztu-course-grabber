export function isLoginPage(text) {
  if (!text) return false;
  if (text.indexOf('id="loginForm"') !== -1) return true;
  if (/<title>\s*\u767b\u5f55\s*<\/title>/.test(text)) return true;
  return false;
}

export function pick(obj, keys, dflt) {
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return dflt;
}

export function toNum(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = String(v).replace(/[^0-9.\-]/g, '');
  if (!m) return null;
  const n = Number(m);
  return Number.isFinite(n) ? n : null;
}

export function uniq(arr) {
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    if (!x) continue;
    if (seen.has(x)) continue;
    seen.add(x);
    out.push(x);
  }
  return out;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

export function short(s, n) {
  const t = String(s === undefined || s === null ? '' : s);
  return t.length > n ? t.slice(0, n) + '...' : t;
}
