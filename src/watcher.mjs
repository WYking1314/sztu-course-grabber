import { EventEmitter } from 'node:events';
import { listCourses, enrollCourse } from './jwxt.mjs';
import { notify } from './notify.mjs';
import { clamp, uniq } from './util.mjs';

export class Watcher extends EventEmitter {
  constructor(cfg, client, targets, opts = {}) {
    super();
    this.cfg = cfg;
    this.client = client;
    this.opts = opts;
    this.targets = (targets || []).map((t, i) => {
      const copy = Object.assign({}, t);
      copy.key = copy.key || copy.id || copy.code || copy.name || ('target-' + i);
      copy.lastRemain = null;
      copy.lastSeen = 0;
      return copy;
    });
    this.running = false;
    this.timer = null;
    this.inflight = false;
    this.grabbed = new Map();
    this.errorStreak = 0;
    this.lastCourses = [];
    this.stats = {
      rounds: 0, lastMs: 0, lastAt: 0, available: 0, errors: 0,
      grabbed: 0, startedAt: 0, sessionExpired: false, message: '未开始',
      pollIntervalMs: cfg.pollIntervalMs || 1000, watched: this.targets.length,
    };
  }

  log(level, message) {
    this.emit('log', { level: level, message: message, time: Date.now() });
  }

  setTargets(targets) {
    this.targets = (targets || []).map((t, i) => {
      const copy = Object.assign({}, t);
      copy.key = copy.key || copy.id || copy.code || copy.name || ('target-' + i);
      copy.lastRemain = null;
      copy.lastSeen = 0;
      return copy;
    });
    this.stats.watched = this.targets.length;
    this.emit('status', this.snapshot());
  }

  start() {
    if (this.running) return false;
    if (!this.targets.length) {
      this.log('warn', '监控列表为空，请先选择要蹲的课程');
      return false;
    }
    this.running = true;
    this.errorStreak = 0;
    this.stats.startedAt = Date.now();
    this.stats.message = '运行中';
    this.log('sys', '开始蹲课，共 ' + this.targets.length + ' 门课程，轮询间隔 ' + (this.cfg.pollIntervalMs || 1000) + ' ms');
    this.emit('started', this.snapshot());
    this.emit('status', this.snapshot());
    this.tick();
    return true;
  }

  stop(reason) {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.running) return false;
    this.running = false;
    this.stats.message = reason || '已停止';
    this.log('sys', '已停止蹲课' + (reason ? ' (' + reason + ')' : ''));
    this.emit('stopped', this.snapshot());
    this.emit('status', this.snapshot());
    return true;
  }

  schedule() {
    if (!this.running) return;
    const minI = this.cfg.minIntervalMs || 300;
    const base = clamp(this.cfg.pollIntervalMs || 1000, minI, 600000);
    const jitter = this.cfg.jitterRatio === undefined ? 0.15 : this.cfg.jitterRatio;
    let delay = Math.round(base * (1 + (Math.random() * 2 - 1) * jitter));
    if (this.errorStreak > 0) delay = Math.min(Math.round(base * Math.pow(1.8, Math.min(4, this.errorStreak))), 20000);
    delay = Math.max(150, delay);
    this.stats.pollIntervalMs = delay;
    this.timer = setTimeout(() => { this.tick(); }, delay);
  }

  matchTarget(t, byId, byCode, byName) {
    if (t.id && byId.has(t.id)) return byId.get(t.id);
    if (t.code && byCode.has(t.code)) {
      const list = byCode.get(t.code);
      const open = list.find((c) => c.remain === null || c.remain > 0);
      return open || list[0];
    }
    if (t.name && byName.has(t.name)) {
      const list = byName.get(t.name);
      const open = list.find((c) => c.remain === null || c.remain > 0);
      return open || list[0];
    }
    return null;
  }

  async tick() {
    if (!this.running || this.inflight) return;
    this.inflight = true;
    const t0 = Date.now();
    try {
      // 目标可能跨多个选课类别（公选课 / 计划选课），每类各查一次
      const types = uniq(this.targets.map((t) => t.type || this.cfg.selectionType || 'ggxxk'));
      let all = [];
      let firstEndpoint = '';
      let roundInfo = null;
      for (const ty of types) {
        const res = await listCourses(this.client, this.cfg, { type: ty });
        if (!res.ok) {
          if (res.sessionExpired) {
            this.stats.sessionExpired = true;
            this.stats.message = '会话已过期，需要重新登录';
            this.log('err', '会话已过期，已暂停蹲课，请重新登录后再开启');
            await notify(this.cfg, 'err', '教务系统会话已过期，蹲课已暂停，请重新登录');
            this.emit('session-expired', this.snapshot());
            this.stop('会话过期');
            return;
          }
          throw new Error(res.error || '查询失败');
        }
        if (!firstEndpoint) firstEndpoint = res.endpoint;
        if (!roundInfo && res.round) roundInfo = res.round;
        all = all.concat(res.courses);
      }
      const res = { ok: true, courses: all, endpoint: firstEndpoint, round: roundInfo };
      this.stats.rounds += 1;
      this.stats.lastMs = Date.now() - t0;
      this.stats.lastAt = Date.now();
      this.errorStreak = 0;
      this.stats.sessionExpired = false;
      this.lastCourses = res.courses;
      // 把最新余量推给界面，避免左侧表格停在旧数据
      this.emit('courses', this.lastCourses.map((c) => ({
        id: c.id, code: c.code, name: c.name,
        remain: c.remain, remainZx: c.remainZx, remainFzx: c.remainFzx,
        enrolled: c.enrolled, capacity: c.capacity,
      })));
      const byId = new Map();
      const byCode = new Map();
      const byName = new Map();
      for (const c of res.courses) {
        if (c.id) byId.set(c.id, c);
        if (c.code) {
          if (!byCode.has(c.code)) byCode.set(c.code, []);
          byCode.get(c.code).push(c);
        }
        if (c.name) {
          if (!byName.has(c.name)) byName.set(c.name, []);
          byName.get(c.name).push(c);
        }
      }
      const pending = [];
      for (const t of this.targets) {
        if (this.grabbed.get(t.key)) continue;
        const course = this.matchTarget(t, byId, byCode, byName);
        if (!course) continue;
        const prev = t.lastRemain;
        t.lastRemain = course.remain;
        t.lastSeen = Date.now();
        t.lastCourseId = course.id;
        if (course.remain === null || course.remain > 0) {
          if (prev === null || prev <= 0 || prev !== course.remain) {
            this.log('ok', '发现名额 → ' + course.name + ' [' + course.code + '] 余量=' + (course.remain === null ? '未知' : course.remain) + ' / 已选=' + (course.enrolled === null ? '?' : course.enrolled) + ' 教师=' + course.teacher + ' 时间=' + course.time);
          }
          pending.push({ target: t, course: course });
        }
      }
      this.stats.available = pending.length;
      this.stats.message = this.running ? '运行中' : this.stats.message;
      if (this.opts.onRound) this.opts.onRound(res, this);
      const limit = this.cfg.maxConcurrentEnroll || 3;
      for (const item of pending.slice(0, limit)) {
        const course = item.course;
        const result = await enrollCourse(this.client, this.cfg, course);
        if (result.ok) {
          this.grabbed.set(item.target.key, { at: Date.now(), message: result.message, courseId: course.id });
          this.stats.grabbed += 1;
          this.log('good', '选课成功 → ' + course.name + ' [' + course.code + '] ' + (result.dryRun ? '(演练模式)' : '') + ' ' + result.message);
          if (!result.dryRun) await notify(this.cfg, 'good', '抢到课程: ' + course.name + ' (' + course.code + ') ' + result.message, { course: course, result: result });
          this.emit('grabbed', { target: item.target, course: course, result: result });
        } else if (result.sessionExpired) {
          this.stats.sessionExpired = true;
          this.stats.message = '会话已过期，需要重新登录';
          this.log('err', '选课返回会话过期，已暂停');
          this.emit('session-expired', this.snapshot());
          this.stop('会话过期');
          return;
        } else {
          this.log('warn', '选课失败 → ' + course.name + ' ' + result.message);
        }
      }
      if (this.targets.length > 0 && this.grabbed.size >= this.targets.length) {
        this.log('good', '所有监控课程均已抢到，自动停止');
        this.emit('all-grabbed', this.snapshot());
        this.stop('已全部抢到');
      }
    } catch (e) {
      this.errorStreak += 1;
      this.stats.errors += 1;
      this.stats.message = '请求异常: ' + e.message;
      this.log('warn', '查询失败(' + this.errorStreak + '): ' + e.message);
    } finally {
      this.inflight = false;
      this.emit('status', this.snapshot());
      this.schedule();
    }
  }

  async checkOnce() {
    const res = await listCourses(this.client, this.cfg, {});
    return res;
  }

  snapshot() {
    return {
      running: this.running,
      stats: Object.assign({}, this.stats),
      targets: this.targets.map((t) => ({
        key: t.key, id: t.id, code: t.code, name: t.name,
        category: t.category, lastRemain: t.lastRemain, lastSeen: t.lastSeen,
        grabbed: !!this.grabbed.get(t.key),
      })),
      grabbed: Array.from(this.grabbed.entries()).map(([k, v]) => ({ key: k, message: v.message, at: v.at })),
    };
  }
}

export default Watcher;
