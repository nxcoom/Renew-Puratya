#!/usr/bin/env node
// 把 src/*.js 与 public/index.html 打包成单文件 Worker：dist/worker.js。
// 该文件既可以直接整段粘贴到 Cloudflare Dashboard 的「Edit code」里部署（方式 B），
// 也可以作为 wrangler.toml 的 main（方式 A）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');

const html = read('public/index.html');
if (html.includes('`') || html.includes('${')) {
  throw new Error('public/index.html 不能包含反引号或 ${，否则无法安全内联到 String.raw 模板字符串');
}

// 这是给 Dashboard 单文件部署用的简单拼接：去掉模块语法后按依赖顺序合并。
// 源码本身仍是正常的 ES Module（src/index.js 从 cron.js / github.js 导入）。
const stripModuleSyntax = (code) =>
  code
    .replace(/^import\s[^\n]*;\s*\n/gm, '')
    .replace(/^export\s+(?!default\b)/gm, '');

const cron = stripModuleSyntax(read('src/cron.js')).trimEnd();
const github = stripModuleSyntax(read('src/github.js')).trimEnd();
const index = stripModuleSyntax(read('src/index.js')).trimEnd();

const header = `// ⚠️ 本文件由 scripts/build-dashboard-bundle.mjs 自动生成，请勿手动修改。
// 用途：Cloudflare Dashboard 在线编辑器只支持单文件，把本文件全部内容
//       粘贴到「Edit code」里 Deploy 即可（README「方式 B」有完整步骤）。
// 重新生成：npm run build:dashboard`;

const out = [
  header,
  `// ==================== cron 解析器（源：src/cron.js） ====================\n${cron}`,
  `// ==================== GitHub API（源：src/github.js） ===================\n${github}`,
  `// ==================== 前端页面（源：public/index.html） ==================\nconst PAGE_HTML = String.raw\`${html}\`;`,
  `// ==================== Worker 入口（源：src/index.js） ===================\n${index}`,
].join('\n\n') + '\n';

mkdirSync(resolve(root, 'dist'), { recursive: true });
writeFileSync(resolve(root, 'dist/worker.js'), out);
console.log(`built dist/worker.js (${Buffer.byteLength(out)} bytes)`);
