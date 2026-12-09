import { pick, toNum, isLoginPage, uniq, short } from './util.mjs';

export const LIST_COLUMNS = [
  ['dwmc', '开课单位'],
  ['kch', '课程号'],
  ['kcmc', '课程名称'],
  ['xf', '学分'],
  ['skls', '上课老师'],
  ['sksj', '上课时间'],
  ['skdd', '上课地点'],
  ['xqmc', '校区'],
  ['xkrs', '已选人数'],
  ['syrs', '剩余名额'],
  ['ctsm', '冲突说明'],
  ['szkcflmc', '课程类别'],
  ['czOper', '操作'],
];

export function normalizeCourse(raw) {
  const enrolled = toNum(pick(raw, ['xkrs', 'yxrs', 'selected', 'yxzrs'], null));
  // 余量字段（实测）：syrs = 剩余人数 = 容量 - 已选，才是真正的剩余名额；
  // syzxwrs=剩余主选人数、syfzxwrs=剩余非主选人数 常常是 0 或负数，不能当主字段。
  const remainZx = toNum(pick(raw, ['syzxwrs'], null));
  const remainFzx = toNum(pick(raw, ['syfzxwrs'], null));
  let remainRaw = toNum(pick(raw, ['syrs', 'syzxwrs', 'syfzxwrs', 'kys', 'remain', 'syrl'], null));
  let capacity = toNum(pick(raw, ['zrs', 'krl', 'jxbkrl', 'kcrl', 'rl', 'zrl'], null));
  if (capacity === null && remainRaw !== null && enrolled !== null) capacity = remainRaw + enrolled;
  if (capacity === null) capacity = toNum(pick(raw, ['pkrs'], null));
  if (remainRaw === null && capacity !== null && enrolled !== null) remainRaw = capacity - enrolled;
  const id = String(pick(raw, ['jx0404id', 'jx0404Id', 'jx0404ID', 'jxid'], ''));
  return {
    id: id,
    jx02id: String(pick(raw, ['jx02id', 'jx02Id', 'jx02ID', 'kcid'], '')),
    code: String(pick(raw, ['kch', 'kch_id', 'kcdm'], '')),
    name: String(pick(raw, ['kcmc', 'kcmcDisplay', 'kcmcStr'], '')),
    category: String(pick(raw, ['szkcflmc', 'kcflmc', 'kcsxmc', 'kcxzmc', 'kclb', 'szjylb', 'fzmc', 'zyfxmc', 'kcfllb', 'kklxmc'], '未分类')),
    unit: String(pick(raw, ['dwmc', 'kkxbmc', 'yxmc', 'kkbm'], '')),
    credit: String(pick(raw, ['xf'], '')),
    teacher: String(pick(raw, ['skls', 'jsmc', 'teacher'], '')),
    time: String(pick(raw, ['sksj', 'sksjStr', 'sksjstr'], '')),
    place: String(pick(raw, ['skdd', 'skddStr', 'classroom'], '')),
    campus: String(pick(raw, ['xqmc'], '')),
    enrolled: enrolled,
    capacity: capacity,
    remain: remainRaw,
    conflict: String(pick(raw, ['ctsm', 'sfct'], '')),
    oper: String(pick(raw, ['czOper', 'czoper', 'oper'], '')),
    remainZx: remainZx,
    remainFzx: remainFzx,
    totalNo: String(pick(raw, ['kczh'], '')),
    group: String(pick(raw, ['fzmc', 'zyfxmc'], '')),
    nature: String(pick(raw, ['kcsxmc', 'kcxzmc'], '')),
    teachMode: String(pick(raw, ['skfsmc'], '')),
    cfbs: String(pick(raw, ['cfbs'], '')),
    registered: toNum(pick(raw, ['pkrs'], null)),
    note: String(pick(raw, ['xkbzstr'], '')),
    raw: raw,
  };
}

export const SELECTION_TYPES = {
  ggxxk: {
    key: 'ggxxk',
    name: '公选课选课',
    page: '/jsxsd/xsxkkc/comeInGgxxkxk',
    list: '/jsxsd/xsxkkc/xsxkGgxxkxk',
    oper: '/jsxsd/xsxkkc/ggxxkxkOper',
  },
  bxqjhxk: {
    key: 'bxqjhxk',
    name: '本学期计划选课',
    page: '/jsxsd/xsxkkc/comeInBxqjhxk',
    list: '/jsxsd/xsxkkc/xsxkBxqjhxk',
    oper: '/jsxsd/xsxkkc/bxqjhxkOper',
  },
};

export function selectionType(cfg, key) {
  const k = key || (cfg && cfg.selectionType) || 'ggxxk';
  return SELECTION_TYPES[k] || SELECTION_TYPES.ggxxk;
}

// 解析选课批次列表：<tr><td>学期</td><td>名称</td><td>时间</td><td><a onclick="toxk('ID')">进入选课</a></td></tr>
export function parseSelectionRounds(html) {
  const rounds = [];
  for (const m of String(html || '').matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const row = m[1];
    const idm = row.match(/toxk\('([^']+)'\)/);
    if (!idm) continue;
    const cells = [];
    for (const c of row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)) {
      cells.push(c[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim());
    }
    rounds.push({ id: idm[1], term: cells[0] || '', name: cells[1] || '', time: cells[2] || '' });
  }
  return rounds;
}

// 必须「进入选课」建立选课会话，否则选课接口只会返回占位页
export async function enterSelection(client, cfg, opts = {}) {
  const res = await client.get('/jsxsd/xsxk/xklc_list', { redirects: 4 });
  const html = res.text || '';
  if (isLoginPage(html)) return { ok: false, sessionExpired: true, rounds: [] };
  const rounds = parseSelectionRounds(html);
  if (!rounds.length) return { ok: false, rounds: [], error: '没有找到选课批次（可能当前未开放选课）' };
  let round = rounds[0];
  if (opts.roundId) round = rounds.find((x) => x.id === opts.roundId) || round;
  try {
    await client.post('/jsxsd/xsxk/mzlist.do', {
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json, text/javascript, */*; q=0.01' },
    });
  } catch (e) { /* 免责声明检查失败不阻断 */ }
  await client.get('/jsxsd/xsxk/xklc_view', { query: { jx0502zbid: round.id }, redirects: 4 });
  await client.get('/jsxsd/xsxk/xsxk_index', { query: { jx0502zbid: round.id }, redirects: 4 });
  cfg.__xkEntered = true;
  cfg.__xkRound = round;
  return { ok: true, round: round, rounds: rounds };
}

function encKeyword(keyword) {
  if (!keyword) return '';
  return encodeURIComponent(String(keyword));
}

export function buildListQuery(cfg, keyword) {
  const extra = cfg.listExtraQuery || {};
  return {
    kcxx: encKeyword(keyword),
    skls: extra.skls || '',
    skxq: extra.skxq || '',
    skjc: extra.skjc || '',
    endJc: extra.endJc || '',
    sfym: extra.sfym === undefined ? 'false' : extra.sfym,
    sfct: extra.sfct === undefined ? 'false' : extra.sfct,
    szjylb: extra.szjylb === undefined ? '' : extra.szjylb,
    sfxx: extra.sfxx === undefined ? 'true' : extra.sfxx,
    skfs: extra.skfs || '',
  };
}

export function buildListForm(cfg, opts = {}) {
  const size = opts.pageSize || cfg.listPageSize || 999;
  const form = {
    sEcho: 1,
    iColumns: LIST_COLUMNS.length,
    sColumns: '',
    iDisplayStart: 0,
    iDisplayLength: size,
    sSearch: '',
    bRegex: 'false',
    bSmart: 'true',
    iSortingCols: 0,
  };
  LIST_COLUMNS.forEach((c, i) => { form['mDataProp_' + i] = c[0]; });
  return form;
}

export function listEndpointCandidates(cfg) {
  return uniq([
    cfg.endpoints && cfg.endpoints.list,
    '/jsxsd/xsxkkc/xsxkGgxxkxk',
    '/jsxsd/xsxkkc/xsxkkcGgxxkxk',
    '/jsxsd/xsxkkc/xsxkGgxxk',
    '/jsxsd/xsxkkc/ggxxkxk',
  ]);
}

export function parseListPayload(text) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, error: '响应为空' };
  let data;
  try { data = JSON.parse(t); } catch (e) { return { ok: false, error: '响应不是 JSON: ' + short(t, 160) }; }
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (e2) { /* keep */ }
  }
  const arr = data && (data.aaData || data.data || data.rows || data.list || data.result);
  if (!Array.isArray(arr)) return { ok: false, error: '响应中找不到课程数组', data: data };
  return { ok: true, rows: arr, data: data };
}

export function isNotLoggedInPayload(data) {
  if (!data || typeof data !== 'object') return false;
  const msg = String(data.msgContent || data.message || data.msg || data.info || '');
  if (/请先登录|未登录|重新登录|登录超时|会话.*(过期|失效)/.test(msg)) return true;
  if (data.flag1 === 2 && /登录/.test(msg)) return true;
  return false;
}

export async function listCourses(client, cfg, opts = {}) {
  const keyword = opts.keyword || '';
  const type = selectionType(cfg, opts.type);
  cfg.selectionType = type.key;

  // 必须先「进入选课」建立选课会话，否则接口只返回占位页
  if (!cfg.__xkEntered || opts.reenter) {
    const e = await enterSelection(client, cfg, { roundId: opts.roundId });
    if (!e.ok) {
      const msg = e.sessionExpired ? '会话已过期，请重新登录教务系统' : (e.error || '进入选课失败');
      return {
        ok: false, sessionExpired: !!e.sessionExpired, courses: [], endpoint: type.list,
        error: msg, rounds: e.rounds || [],
      };
    }
  }

  const candidates = uniq([type.list, '/jsxsd/xsxkkc/xsxkGgxxkxk']);
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const ep of candidates) {
      let res;
      try {
        res = await client.post(ep, {
          query: buildListQuery(cfg, keyword),
          form: buildListForm(cfg, opts),
          headers: {
            'X-Requested-With': 'XMLHttpRequest',
            Accept: 'application/json, text/javascript, */*; q=0.01',
            Referer: cfg.baseUrl + type.page,
          },
        });
      } catch (e) {
        lastError = e.message;
        continue;
      }
      const text = res.text || '';
      if (isLoginPage(text)) {
        cfg.__xkEntered = false;
        return { ok: false, sessionExpired: true, courses: [], error: '会话已过期，需要重新登录', endpoint: ep };
      }
      const parsed = parseListPayload(text);
      if (parsed.data && isNotLoggedInPayload(parsed.data)) {
        cfg.__xkEntered = false;
        return { ok: false, sessionExpired: true, courses: [], error: '会话已过期，需要重新登录', endpoint: ep };
      }
      if (!parsed.ok) {
        lastError = parsed.error;
        continue;
      }
      cfg.__listEndpoint = ep;
      const courses = parsed.rows.map((r) => {
        const c = normalizeCourse(r);
        c.type = type.key;
        return c;
      });
      return {
        ok: true,
        endpoint: ep,
        type: type.key,
        typeName: type.name,
        round: cfg.__xkRound || null,
        courses: courses,
        total: courses.length,
        raw: parsed.rows,
      };
    }
    // 第一次失败通常是因为选课会话没建立，重新进入后再试一轮
    if (attempt === 0) {
      cfg.__xkEntered = false;
      const e2 = await enterSelection(client, cfg, { roundId: opts.roundId });
      if (!e2.ok) break;
    }
  }
  return { ok: false, courses: [], error: lastError || '查询失败', endpoint: type.list };
}

export function splitArgs(s) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

export function parseOperArgs(oper) {
  if (!oper) return null;
  const s = String(oper);
  let m = s.match(/xsxkOper\s*\(([^)]*)\)/);
  let inner = m ? m[1] : null;
  if (inner === null) {
    m = s.match(/([A-Za-z_$][A-Za-z0-9_$]*[Oo]per)\s*\(([^)]*)\)/);
    if (m) inner = m[2];
  }
  if (inner === null) return null;
  const args = splitArgs(inner);
  return { jx0404id: args[0], xkzy: args[1], trjf: args[2], kcid: args[3], cfbs: args[4] };
}

export function isEnrollSuccess(data, text) {
  if (data && isNotLoggedInPayload(data)) {
    return { ok: false, sessionExpired: true, message: '会话已过期，需要重新登录', flag: data.flag1, data: data };
  }
  const message = data ? String(data.message || data.msg || data.info || data.msgContent || data.result || '') : String(text || '').slice(0, 200);
  let flag = null;
  if (data) {
    if (data.success !== undefined) flag = data.success;
    else if (data.flag !== undefined) flag = data.flag;
    else if (data.code !== undefined) flag = data.code;
    else if (data.flag1 !== undefined) flag = data.flag1;
  }
  const flagOk = flag === true || flag === 'true' || flag === 1 || flag === '1' || flag === 200 || flag === '200';
  const flagBad = flag === false || flag === 'false' || flag === 0 || flag === '0' || flag === 2 || flag === 3;
  const msgOk = /成功/.test(message) && !/失败|不成功/.test(message);
  const msgBad = /失败|已满|人数已满|冲突|不允许|不能|已选过|重复|请先登录|未登录/.test(message);
  const ok = flagBad || msgBad ? false : (flagOk || msgOk);
  return { ok: ok, message: message, flag: flag, data: data };
}

export async function enrollCourse(client, cfg, course, opts = {}) {
  const a = parseOperArgs(course.oper) || {};
  const jx0404id = a.jx0404id || course.id || '';
  const kcid = a.kcid || course.jx02id || '';
  const cfbs = a.cfbs === undefined || a.cfbs === '' ? 'null' : a.cfbs;
  const xkzy = a.xkzy || '';
  const trjf = a.trjf || '';
  if (!jx0404id) return { ok: false, key: course.id, message: '缺少教学班ID(jx0404id)，无法选课' };
  if (opts.dryRun || cfg.dryRun) {
    return { ok: true, dryRun: true, key: jx0404id, message: '演练模式：本应提交选课 ' + course.name + ' (' + jx0404id + ')' };
  }
  const query = { kcid: kcid, cfbs: cfbs, jx0404id: jx0404id, xkzy: xkzy, trjf: trjf };
  const enrollEp = selectionType(cfg, course && course.type).oper || cfg.endpoints.enroll;
  let res;
  try {
    res = await client.get(enrollEp, {
      query: query,
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/javascript, */*; q=0.01',
        Referer: cfg.baseUrl + (cfg.endpoints.entry || '/jsxsd/xsxkkc/comeInGgxxkxk'),
      },
    });
  } catch (e) {
    return { ok: false, key: jx0404id, message: '选课请求失败: ' + e.message };
  }
  const text = (res.text || '').trim();
  if (isLoginPage(text)) return { ok: false, key: jx0404id, sessionExpired: true, message: '会话已过期' };
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  const verdict = isEnrollSuccess(data, text);
  return {
    ok: verdict.ok,
    key: jx0404id,
    sessionExpired: !!verdict.sessionExpired,
    message: verdict.message || short(text, 200),
    raw: data || text.slice(0, 400),
  };
}

export default { listCourses, enrollCourse, normalizeCourse, parseOperArgs, buildListForm, buildListQuery };
