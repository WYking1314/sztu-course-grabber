// 把发布所需的文件收集到 dist/sztu-course-grabber-v<version>/
// 用法: node scripts/build-release.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const folder = 'sztu-course-grabber-v' + pkg.version;
const outRoot = path.join(root, 'dist');
const dest = path.join(outRoot, folder);

const FILES = [
  'package.json', 'README.md', 'LICENSE', 'AUTHORS.md', 'config.example.json', '.gitignore',
  'ui.html', 'selftest.mjs',
  'start-ui.bat', 'start-background.bat', 'start-watch.bat', 'stop.bat', 'login.bat', 'sso-login.bat',
  'start-ui.sh', 'start-background.sh', 'stop.sh',
];
const DIRS = ['src'];

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });

const copied = [];
for (const f of FILES) {
  const src = path.join(root, f);
  if (!fs.existsSync(src)) continue;
  fs.copyFileSync(src, path.join(dest, f));
  copied.push(f);
}
for (const d of DIRS) {
  const src = path.join(root, d);
  if (!fs.existsSync(src)) continue;
  fs.cpSync(src, path.join(dest, d), { recursive: true });
  copied.push(d + '/');
}

// 安全检查：发布包里绝不能带 data/（会话、邮箱密码、课程数据）
if (fs.existsSync(path.join(dest, 'data'))) {
  console.error('错误: 发布包里出现了 data/ 目录，已中止');
  process.exit(1);
}
for (const must of ['src/cli.mjs', 'src/ui.mjs', 'ui.html', 'package.json', 'README.md', 'LICENSE']) {
  if (!fs.existsSync(path.join(dest, must))) {
    console.error('错误: 缺少必需文件 ' + must);
    process.exit(1);
  }
}

console.log('已生成: ' + dest);
console.log('包含 ' + copied.length + ' 项');
