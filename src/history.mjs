import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDir, readJson, writeJson } from './store.mjs';

export const HISTORY_DIR = path.join(DATA_DIR, 'history');
export const HISTORY_INDEX = path.join(HISTORY_DIR, 'index.json');
const MAX_ENTRIES = 200;

function pad(n) { return (n < 10 ? '0' : '') + n; }
export function fmtAt(d) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' '
    + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}
function stamp(d) {
  return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-'
    + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

function readIndex() {
  const idx = readJson(HISTORY_INDEX, []);
  return Array.isArray(idx) ? idx : [];
}

export function listHistory(type) {
  const arr = readIndex();
  return (type ? arr.filter((e) => e.type === type) : arr).map((e) => ({
    id: e.id, type: e.type, typeName: e.typeName, at: e.at, atText: e.atText,
    total: e.total, withSpot: e.withSpot, source: e.source, round: e.round || null,
  }));
}

// 保存一份快照。source: refresh | capture | schedule | manual
export function saveSnapshot(cfg, opts) {
  const courses = Array.isArray(opts.courses) ? opts.courses : [];
  const at = opts.at ? new Date(opts.at) : new Date();
  const type = opts.type || 'ggxxk';
  const id = type + '-' + stamp(at) + (opts.source ? '-' + opts.source : '');
  const entry = {
    id: id,
    type: type,
    typeName: opts.typeName || type,
    at: at.getTime(),
    atText: fmtAt(at),
    total: courses.length,
    withSpot: courses.filter((c) => c.remain !== null && c.remain > 0).length,
    source: opts.source || 'manual',
    round: opts.round || null,
    file: id + '.json',
  };
  try {
    ensureDir(HISTORY_DIR);
    writeJson(path.join(HISTORY_DIR, entry.file), Object.assign({}, entry, { courses: courses }));
    const arr = readIndex();
    arr.unshift(entry);
    while (arr.length > MAX_ENTRIES) {
      const old = arr.pop();
      try { fs.unlinkSync(path.join(HISTORY_DIR, old.file)); } catch (e) { /* ignore */ }
    }
    writeJson(HISTORY_INDEX, arr);
    return entry;
  } catch (e) {
    return Object.assign({}, entry, { error: e.message });
  }
}

export function loadSnapshot(id) {
  const arr = readIndex();
  const e = arr.find((x) => x.id === id);
  if (!e) return null;
  try {
    return readJson(path.join(HISTORY_DIR, e.file), null);
  } catch (err) {
    return null;
  }
}

export function deleteSnapshot(id) {
  const arr = readIndex();
  const e = arr.find((x) => x.id === id);
  if (!e) return { ok: false, error: '快照不存在' };
  try { fs.unlinkSync(path.join(HISTORY_DIR, e.file)); } catch (err) { /* ignore */ }
  writeJson(HISTORY_INDEX, arr.filter((x) => x.id !== id));
  return { ok: true };
}

export function lastSnapshotAt(type) {
  const arr = readIndex();
  const e = type ? arr.find((x) => x.type === type) : arr[0];
  return e ? e.at : 0;
}

export default { HISTORY_DIR, HISTORY_INDEX, listHistory, saveSnapshot, loadSnapshot, deleteSnapshot, lastSnapshotAt, fmtAt };
