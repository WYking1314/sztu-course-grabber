function strip(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// "2-3,5-6,9-18(周)" -> [2,3,5,6,9..18]
export function parseWeeks(s) {
  const set = new Set();
  const t = String(s || '').replace(/[（(][^）)]*[）)]/g, '').trim();
  for (const raw of t.split(/[,，、]/)) {
    const part = raw.trim();
    if (!part) continue;
    const m = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let i = lo; i <= hi && i - lo < 60; i++) set.add(i);
      continue;
    }
    const n = part.match(/^(\d+)$/);
    if (n) set.add(Number(n[1]));
  }
  return Array.from(set).sort((a, b) => a - b);
}

function fontBlocks(divHtml) {
  const out = [];
  for (const m of String(divHtml).matchAll(/<font([^>]*)>([\s\S]*?)<\/font>/gi)) {
    const attrs = m[1] || '';
    const title = (attrs.match(/title=['"]([^'"]*)['"]/) || [])[1] || '';
    const hidden = /display:\s*none/i.test(attrs) || /name=['"]wkxx['"]/i.test(attrs);
    const lines = String(m[2]).split(/<br\s*\/?>/i).map(strip).filter(Boolean);
    out.push({ title: title, text: strip(m[2]), lines: lines, hidden: hidden });
  }
  return out;
}

// 解析 /jsxsd/xskb/xskb_list.do
export function parseTimetable(html) {
  const src = String(html || '');
  const s = src.indexOf('id="timetable"');
  if (s === -1) return { ok: false, error: '页面里没有找到课表表格' };
  const e = src.indexOf('</table>', s);
  const tbl = src.slice(s, e === -1 ? src.length : e);

  const headTr = tbl.slice(0, tbl.indexOf('</tr>'));
  const days = [];
  for (const m of headTr.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)) {
    const x = strip(m[1]);
    if (x) days.push(x);
  }

  const periods = [];
  for (const trm of tbl.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const tr = trm[1];
    const thm = tr.match(/^\s*<th[^>]*>([\s\S]*?)<\/th>/i);
    if (!thm) continue;
    const thText = thm[1].replace(/<br\s*\/?>/gi, ' | ').replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    const pm = thText.match(/第\s*([\d\s,，]+)\s*节/);
    if (!pm) continue;
    const nums = (pm[1].match(/\d+/g) || []).map(Number);
    if (!nums.length) continue;
    const tm = thText.match(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/);
    const jc = (thText.match(/\(([\d,，]+)\s*小节\)/) || [])[1] || '';

    const tds = [];
    for (const tdm of tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)) tds.push(tdm[1]);

    const cells = [];
    tds.forEach((td, dayIdx) => {
      const compact = [];
      const detailed = [];
      for (const dm of td.matchAll(/<div[^>]*class="(kbcontent1|kbcontent)"[^>]*>([\s\S]*?)<\/div>\s*(?=<div|$)/gi)) {
        (dm[1] === 'kbcontent1' ? compact : detailed).push(dm[2]);
      }
      const list = [];
      for (const block of compact) {
        for (const chunk of block.split(/-{6,}/)) {
          const fonts = fontBlocks(chunk).filter((f) => !f.hidden);
          if (!fonts.length) continue;
          const nameFont = fonts.find((f) => !f.title);
          if (!nameFont) continue;
          const weeksFont = fonts.find((f) => /周次/.test(f.title));
          const roomFont = fonts.find((f) => /教室/.test(f.title));
          const lines = nameFont.lines || [];
          list.push({
            name: (lines[0] || '').trim(),
            classes: lines.slice(1).join(' ').trim(),
            weeksText: weeksFont ? weeksFont.text : '',
            weeks: parseWeeks(weeksFont ? weeksFont.text : ''),
            room: roomFont ? roomFont.text : '',
            teacher: '',
          });
        }
      }
      // 详细块按顺序补教师
      let di = 0;
      for (const block of detailed) {
        const fonts = fontBlocks(block);
        const teacher = fonts.find((f) => /^教师$/.test(f.title));
        if (!teacher) continue;
        if (list[di] && !list[di].teacher) list[di].teacher = teacher.text;
        di += 1;
      }
      // 同格同名同教室的条目合并周次（学校把不同周次拆成多条）
      const merged = [];
      for (const cr of list) {
        const key = cr.name + '|' + cr.room;
        const hit = merged.find((x) => x.key === key);
        if (hit) {
          hit.weeks = Array.from(new Set(hit.weeks.concat(cr.weeks))).sort((a, b) => a - b);
          if (!hit.teacher && cr.teacher) hit.teacher = cr.teacher;
          hit.weeksText = hit.weeks.length ? (hit.weeksText ? hit.weeksText + ' / ' + cr.weeksText : cr.weeksText) : hit.weeksText;
        } else {
          merged.push(Object.assign({ key: key }, cr));
        }
      }
      if (merged.length) {
        cells.push({ day: dayIdx + 1, dayName: days[dayIdx] || ('周' + (dayIdx + 1)), courses: merged });
      }
    });

    periods.push({
      index: periods.length,
      periods: nums,
      label: nums.length > 1 ? ('第' + nums[0] + '-' + nums[nums.length - 1] + '节') : ('第' + nums[0] + '节'),
      jc: jc,
      start: tm ? tm[1] : '',
      end: tm ? tm[2] : '',
      cells: cells,
    });
  }

  // 学校把「第15节 18:00-18:40」放在表格最后一行，按 DOM 顺序会导致时间错乱。
  // 这里按实际上课时间排序；并把「超过14节且当天没课」的空行去掉。
  const kept = periods
    .filter((p) => !(Math.max.apply(null, p.periods) > 14 && p.cells.length === 0))
    .sort((a, b) => String(a.start || '99:99').localeCompare(String(b.start || '99:99')))
    .map((p, i) => Object.assign({}, p, { index: i }));

  return {
    ok: kept.length > 0,
    days: days,
    periods: kept,
    count: kept.reduce((n, p) => n + p.cells.reduce((m, c) => m + c.courses.length, 0), 0),
  };
}

export async function fetchTimetable(client, cfg) {
  const res = await client.get('/jsxsd/xskb/xskb_list.do', { redirects: 3 });
  const t = res.text || '';
  if (/id="loginForm"/.test(t)) return { ok: false, sessionExpired: true, error: '会话已过期' };
  const r = parseTimetable(t);
  if (r.ok) r.fetchedAt = Date.now();
  return r;
}

export default { parseTimetable, fetchTimetable, parseWeeks };
