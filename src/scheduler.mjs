import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA_DIR, ensureDir, readJson, writeJson } from './store.mjs';
import { listCourses } from './jwxt.mjs';
import { logLine } from './notify.mjs';
import { saveSnapshot } from './history.mjs';

export const SCHEDULE_FILE = path.join(DATA_DIR, 'schedule.json');
export const SNAP_DIR = path.join(DATA_DIR, 'snapshots');

function pad(n) { return (n < 10 ? '0' : '') + n; }

export function fmtTime(d) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' '
    + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function stampOf(d) {
  return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-'
    + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

// 支持两种写法：
//   "09:00" 或 "09:00:30"        -> 每天这个时刻
//   "2026-12-10 09:00"           -> 指定时刻（一次性）
export function parseWhen(spec) {
  const s = String(spec === undefined || spec === null ? '' : spec).trim();
  if (!s) return null;
  const now = Date.now();
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    const se = Number(m[3] || 0);
    if (h > 23 || mi > 59 || se > 59) return null;
    const d = new Date();
    d.setHours(h, mi, se, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return { mode: 'daily', time: pad(h) + ':' + pad(mi), nextAt: d.getTime() };
  }
  const d = new Date(s.replace(' ', 'T'));
  if (isNaN(d.getTime())) return null;
  return { mode: 'at', time: s, nextAt: d.getTime() };
}

function nextDailyAt(hhmm) {
  const m = String(hhmm).match(/^(\d{1,2}):(\d{2})/);
  const h = m ? Number(m[1]) : 9;
  const mi = m ? Number(m[2]) : 0;
  const d = new Date();
  d.setHours(h, mi, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export class Scheduler extends EventEmitter {
  constructor(cfg, client, opts) {
    super();
    this.cfg = cfg;
    this.client = client;
    this.opts = opts || {};
    this.jobs = [];
    this.timer = null;
    this.running = false;
    this.load();
  }

  load() {
    const list = readJson(SCHEDULE_FILE, []);
    this.jobs = Array.isArray(list) ? list : [];
    let dirty = false;
    for (const j of this.jobs) {
      if (!j.nextAt && j.enabled && !j.done) {
        const p = parseWhen(j.when);
        if (p) { j.mode = p.mode; j.nextAt = p.nextAt; dirty = true; }
      }
    }
    if (dirty) this.save();
  }

  save() {
    try {
      ensureDir(DATA_DIR);
      writeJson(SCHEDULE_FILE, this.jobs);
    } catch (e) { logLine('warn', '保存定时任务失败: ' + e.message); }
  }

  list() {
    return this.jobs.map((j) => ({
      id: j.id, name: j.name, when: j.when, mode: j.mode, types: j.types,
      watch: !!j.watch, enabled: !!j.enabled, done: !!j.done,
      nextAt: j.nextAt || null, nextAtText: j.nextAt ? fmtTime(new Date(j.nextAt)) : '',
      lastRun: j.lastRun || null, lastRunText: j.lastRun ? fmtTime(new Date(j.lastRun)) : '',
      lastResult: j.lastResult || '',
    }));
  }

  add(input) {
    const p = parseWhen(input && input.when);
    if (!p) return { ok: false, error: '时间格式不对。请填 "09:00"（每天）或 "2026-12-10 09:00"（一次性）' };
    if (p.mode === 'at' && p.nextAt <= Date.now()) return { ok: false, error: '这个时间已经过去了，请填未来的时间' };
    const types = (input.types && input.types.length ? input.types : ['ggxxk']).filter((t) => t === 'ggxxk' || t === 'bxqjhxk');
    const job = {
      id: 'sch-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      name: String(input.name || (p.mode === 'daily' ? '每天 ' + p.time + ' 抓取' : p.time + ' 抓取')),
      when: input.when,
      mode: p.mode,
      time: p.time,
      types: types.length ? types : ['ggxxk'],
      watch: !!input.watch,
      enabled: true,
      done: false,
      nextAt: p.nextAt,
      lastRun: null,
      lastResult: '',
    };
    this.jobs.push(job);
    this.save();
    logLine('sys', '已添加定时抓取: ' + job.name + ' -> ' + fmtTime(new Date(job.nextAt)));
    this.emit('change', this.list());
    return { ok: true, job: job };
  }

  remove(id) {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.save();
    this.emit('change', this.list());
    return { ok: this.jobs.length !== before };
  }

  runNow(id) {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) return { ok: false, error: '任务不存在' };
    j._firing = false;
    this.fire(j);
    return { ok: true };
  }

  setEnabled(id, enabled) {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) return { ok: false, error: '任务不存在' };
    j.enabled = !!enabled;
    if (j.enabled && !j.done) {
      const p = parseWhen(j.when);
      if (p) { j.mode = p.mode; j.nextAt = p.nextAt; }
    }
    this.save();
    this.emit('change', this.list());
    return { ok: true };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => { this.tick(); }, 15000);
    if (this.timer.unref) this.timer.unref();
    setTimeout(() => this.tick(), 1500);
    logLine('sys', '定时抓取调度器已启动，当前 ' + this.jobs.filter((j) => j.enabled && !j.done).length + ' 个待执行任务');
  }

  stop() {
    this.running = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  async tick() {
    if (!this.running) return;
    const now = Date.now();
    for (const j of this.jobs) {
      if (!j.enabled || j.done || j._firing) continue;
      if (!j.nextAt || j.nextAt > now) continue;
      this.fire(j);
    }
  }

  async fire(job) {
    if (job._firing) return;
    job._firing = true;
    const at = new Date();
    logLine('sys', '定时抓取开始: ' + job.name);
    this.emit('log', { level: 'info', message: '定时抓取开始：' + job.name, time: Date.now() });
    let results = [];
    try {
      results = await this.capture(job.types, { jobId: job.id, jobName: job.name });
    } catch (e) {
      results = [{ ok: false, error: e.message }];
    }
    job.lastRun = at.getTime();
    job.lastResult = results.map((r) => r.ok
      ? (r.typeName + ': ' + r.total + ' 门（有余量 ' + r.withSpot + '）')
      : ('失败: ' + r.error)).join(' | ');
    job._firing = false;
    job._lastResults = results;

    if (job.mode === 'daily') {
      job.nextAt = nextDailyAt(job.time);
    } else {
      job.done = true;
      job.enabled = false;
      job.nextAt = null;
    }
    this.save();
    this.emit('change', this.list());

    if (job.watch && results.some((r) => r.ok) && this.opts.startWatcher) {
      try {
        const r = this.opts.startWatcher();
        logLine('sys', '定时抓取完成，已自动开始蹲课: ' + (r && r.message ? r.message : 'ok'));
      } catch (e) {
        logLine('warn', '自动开始蹲课失败: ' + e.message);
      }
    }
  }

  // 抓一次数据并落盘
  async capture(types, meta) {
    const list = (types && types.length ? types : ['ggxxk']);
    const at = new Date();
    const results = [];
    for (const ty of list) {
      let r;
      try {
        r = await listCourses(this.client, this.cfg, { type: ty, reenter: true });
      } catch (e) {
        r = { ok: false, error: e.message };
      }
      if (!r.ok) {
        results.push({ type: ty, ok: false, error: r.error || '查询失败', sessionExpired: !!r.sessionExpired });
        logLine('warn', '抓取失败 [' + ty + ']: ' + (r.error || '未知错误'));
        continue;
      }
      const withSpot = r.courses.filter((c) => c.remain !== null && c.remain > 0);
      const entry = saveSnapshot(this.cfg, {
        type: ty,
        typeName: r.typeName || ty,
        round: r.round || null,
        courses: r.courses,
        source: meta && meta.manual ? 'manual' : 'schedule',
      });
      results.push({
        type: ty, typeName: r.typeName || ty, ok: true,
        total: r.courses.length, withSpot: withSpot.length,
        snapshotId: entry.id, round: r.round || null,
      });
      logLine('good', '抓取完成 [' + (r.typeName || ty) + ']: ' + r.courses.length + ' 门，有余量 ' + withSpot.length + ' 门（已存快照 ' + entry.id + '）');
    }
    this.emit('capture', { at: at.getTime(), atText: fmtTime(at), results: results });
    return results;
  }

  latestSnapshot(type) {
    const f = path.join(SNAP_DIR, 'latest-' + (type || 'ggxxk') + '.json');
    return readJson(f, null);
  }
}

export default Scheduler;
