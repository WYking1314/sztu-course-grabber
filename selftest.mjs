import { encodeInp, buildEncoded } from './src/b64.mjs';
import { parseOperArgs, normalizeCourse, listCourses } from './src/jwxt.mjs';
import { loadConfig } from './src/store.mjs';
import { HttpClient } from './src/http.mjs';
import { verifySession } from './src/login.mjs';
import { parseWhen } from './src/scheduler.mjs';

let fails = 0;
const check = (name, cond, extra) => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); if (!cond) fails++; };

let b64ok = true;
for (const c of ['admin','123456','Passw0rd!','a','ab','abc','abcd','Zz9!@#$%^&*()_+']) {
  const mine = encodeInp(c), ref = Buffer.from(c,'binary').toString('base64');
  if (mine !== ref) { b64ok = false; console.log('  mismatch', c, mine, ref); }
}
check('encodeInp == base64', b64ok);
check('buildEncoded format', buildEncoded('a','b') === 'YQ==%%%Yg==', buildEncoded('a','b'));

const args = parseOperArgs("xsxkOper('123','','','456','null')");
check('parseOperArgs', args && args.jx0404id==='123' && args.kcid==='456' && args.cfbs==='null', JSON.stringify(args));
const args2 = parseOperArgs('xsxkOper("1","2","3","4","5")');
check('parseOperArgs double-quote', args2 && args2.xkzy==='2' && args2.cfbs==='5', JSON.stringify(args2));
check('parseOperArgs null-safe', parseOperArgs('') === null);

const n = normalizeCourse({ jx0404id:'1', kch:'A1', kcmc:'测试课', szkcflmc:'艺术类', xkrs:'30', syrs:'5', xf:'2', skls:'张老师', czOper:"xsxkOper('1','','','2','null')" });
check('normalize remain', n.remain === 5, 'remain='+n.remain);
check('normalize category', n.category === '艺术类');
check('normalize capacity derived', n.capacity === 35, 'cap='+n.capacity);
const n2 = normalizeCourse({ jx0404id:'2', kch:'B2', kcmc:'X', xkrs:'40', zrs:'40' });
check('normalize remain from capacity', n2.remain === 0, 'remain='+n2.remain);

const p1 = parseWhen('09:00');
check('parseWhen 每天', p1 && p1.mode === 'daily' && p1.nextAt > Date.now(), p1 ? 'next=' + new Date(p1.nextAt).toLocaleString() : 'null');
const p2 = parseWhen('2099-01-01 09:00');
check('parseWhen 一次性', p2 && p2.mode === 'at', p2 ? 'next=' + new Date(p2.nextAt).toLocaleString() : 'null');
check('parseWhen 非法返回 null', parseWhen('乱写') === null);
check('parseWhen 空返回 null', parseWhen('') === null);

const cfg = loadConfig();
console.log('baseUrl =', cfg.baseUrl);
const client = new HttpClient(cfg.baseUrl, { strictSSL: cfg.strictSSL, timeout: 15000 });
const r = await listCourses(client, cfg, {});
check('unauth list -> sessionExpired', r.ok === false && r.sessionExpired === true, 'ok='+r.ok+' se='+r.sessionExpired+' err='+r.error);
const v = await verifySession(client, cfg);
check('unauth verifySession false', v === false);

console.log(fails === 0 ? '\nALL TESTS PASSED' : '\n' + fails + ' TEST(S) FAILED');
process.exitCode = fails ? 1 : 0;
