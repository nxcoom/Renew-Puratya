// ⚠️ 本文件由 scripts/build-dashboard-bundle.mjs 自动生成，请勿手动修改。
// 用途：Cloudflare Dashboard 在线编辑器只支持单文件，把本文件全部内容
//       粘贴到「Edit code」里 Deploy 即可（README「方式 B」有完整步骤）。
// 重新生成：npm run build:dashboard

// ==================== cron 解析器（源：src/cron.js） ====================
// 精简版 5 字段 cron 解析器，语义与 GitHub Actions schedule 一致（UTC 时间）。
// 支持：* , - / 数字；分(0-59) 时(0-23) 日(1-31) 月(1-12) 周(0-7，0 和 7 都是周日)。
// “日”与“周”同时受限时采用 Vixie cron 的 OR 语义（任一匹配即触发）。

function parseSegment(seg, min, max, fieldName, values) {
  if (!/^[0-9*/-]+$/.test(seg)) {
    throw new Error(`字段 "${fieldName}" 含非法字符: "${seg}"`);
  }
  let step = 1;
  let rangePart = seg;
  const slashIdx = seg.indexOf('/');
  if (slashIdx !== -1) {
    rangePart = seg.slice(0, slashIdx);
    step = parseInt(seg.slice(slashIdx + 1), 10);
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`字段 "${fieldName}" 步进无效: "${seg}"`);
    }
  }
  let lo = min;
  let hi = max;
  if (rangePart !== '' && rangePart !== '*') {
    const dashIdx = rangePart.indexOf('-');
    if (dashIdx !== -1) {
      lo = parseInt(rangePart.slice(0, dashIdx), 10);
      hi = parseInt(rangePart.slice(dashIdx + 1), 10);
    } else {
      lo = parseInt(rangePart, 10);
      // “5/15”按 Vixie cron 语义：从 5 开始每 15 一直到最大值
      if (slashIdx === -1) hi = lo;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi)) {
      throw new Error(`字段 "${fieldName}" 值无效: "${seg}"`);
    }
  }
  if (lo < min || hi > max || lo > hi) {
    throw new Error(`字段 "${fieldName}" 超出范围 [${min}-${max}]: "${seg}"`);
  }
  for (let v = lo; v <= hi; v += step) values.add(v);
}

function parseFieldPart(part, min, max, fieldName) {
  const values = new Set();
  // 逗号分隔多段，每段可含范围(-)与步进(/)
  for (const seg of part.split(',')) {
    if (!seg) throw new Error(`字段 "${fieldName}" 含空段: "${part}"`);
    parseSegment(seg, min, max, fieldName, values);
  }
  if (!values.size) throw new Error(`字段 "${fieldName}" 为空: "${part}"`);
  return values;
}

// 解析 cron 表达式，非法时抛出含中文说明的 Error
function parseCron(expr) {
  if (typeof expr !== 'string' || !expr.trim()) {
    throw new Error('cron 表达式不能为空');
  }
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`cron 需要 5 个字段（分 时 日 月 周），实际 ${parts.length} 个`);
  }
  const minute = parseFieldPart(parts[0], 0, 59, '分');
  const hour = parseFieldPart(parts[1], 0, 23, '时');
  const dom = parseFieldPart(parts[2], 1, 31, '日');
  const month = parseFieldPart(parts[3], 1, 12, '月');
  const dowRaw = parseFieldPart(parts[4], 0, 7, '周');
  const dow = new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)));
  return {
    expr,
    minute,
    hour,
    dom,
    month,
    dow,
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

// 判断某个 UTC 时间是否匹配（整分钟精度）
function cronMatches(date, parsed) {
  if (!parsed.month.has(date.getUTCMonth() + 1)) return false;
  const domOk = parsed.dom.has(date.getUTCDate());
  const dowOk = parsed.dow.has(date.getUTCDay());
  let dayOk;
  if (parsed.domRestricted && parsed.dowRestricted) dayOk = domOk || dowOk;
  else if (parsed.domRestricted) dayOk = domOk;
  else if (parsed.dowRestricted) dayOk = dowOk;
  else dayOk = true;
  if (!dayOk) return false;
  return parsed.hour.has(date.getUTCHours()) && parsed.minute.has(date.getUTCMinutes());
}

// 从 fromMs 所在分钟槽（含）往前找最近一个匹配的槽，返回 { slot, ms, iso } 或 null。
// slot = UTC 分钟序号（floor(ms/60000)），用于去重判断。
// 包含当前槽：调度器在整点分钟醒来时（如 09:00:05），当前分钟本身就可能是应触发槽。
function prevMatchTs(fromMs, parsed, maxLookMinutes = 44640) {
  const startSlot = Math.floor(fromMs / 60000);
  for (let i = 0; i <= maxLookMinutes; i++) {
    const slot = startSlot - i;
    const d = new Date(slot * 60000);
    if (cronMatches(d, parsed)) return { slot, ms: slot * 60000, iso: d.toISOString() };
  }
  return null;
}

// 从 fromMs 往后找下一个匹配的分钟槽（严格未来），返回 { slot, ms, iso } 或 null
function nextMatchTs(fromMs, parsed, maxLookMinutes = 44640) {
  const startSlot = Math.floor(fromMs / 60000);
  for (let i = 1; i <= maxLookMinutes; i++) {
    const slot = startSlot + i;
    const d = new Date(slot * 60000);
    if (cronMatches(d, parsed)) return { slot, ms: slot * 60000, iso: d.toISOString() };
  }
  return null;
}

// ==================== GitHub API（源：src/github.js） ===================
// GitHub REST API 封装：列出仓库工作流、触发 workflow_dispatch。
// token 仅存在于 Worker 端（secret），不会暴露给浏览器。

const API_BASE = 'https://api.github.com';

function ghHeaders(token, withJson = false) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    // GitHub API 强制要求 User-Agent
    'User-Agent': 'cf-worker-gh-actions-trigger',
  };
  if (withJson) headers['Content-Type'] = 'application/json';
  return headers;
}

async function ghFetch(token, path, init = {}) {
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...init, headers: { ...ghHeaders(token, !!init.body), ...init.headers } });
  } catch (e) {
    return { ok: false, status: 0, body: { message: `无法连接 GitHub API: ${e?.message || e}` } };
  }
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text.slice(0, 500) };
    }
  }
  return { res, ok: res.ok, status: res.status, body };
}

// 列出仓库的全部工作流（用于前端下拉选择）
async function listWorkflows(token, repo) {
  const r = await ghFetch(token, `/repos/${repo}/actions/workflows?per_page=100`);
  if (!r.ok) {
    const hint = r.status === 404 ? '（仓库不存在、无权限，或 token 未授权该仓库）' : '';
    return { ok: false, status: r.status, error: (r.body?.message || 'GitHub API 请求失败') + hint };
  }
  const workflows = (r.body?.workflows || []).map((w) => ({
    name: w.name,
    path: w.path, // 形如 .github/workflows/deploy.yml
    state: w.state, // active / disabled_*
  }));
  return { ok: true, workflows };
}

// 触发工作流：POST /repos/{owner}/{repo}/actions/workflows/{workflow_file}/dispatches
async function dispatchWorkflow(token, repo, workflowFile, ref) {
  const r = await ghFetch(
    token,
    `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`,
    { method: 'POST', body: JSON.stringify({ ref }) }
  );
  if (r.status === 204) return { ok: true };
  if (r.status === 422) {
    return {
      ok: false,
      status: 422,
      error:
        (r.body?.message || 'Unprocessable Entity') +
        '（常见原因：该工作流没有 workflow_dispatch 触发器、ref 不存在、或工作流已被禁用）',
    };
  }
  if (r.status === 401 || r.status === 403) {
    return { ok: false, status: r.status, error: (r.body?.message || '认证失败') + '（检查 GITHUB_TOKEN 是否有效、是否具有该仓库的 Actions 写权限）' };
  }
  return { ok: false, status: r.status, error: r.body?.message || `GitHub API 返回 ${r.status}` };
}

// ==================== 前端页面（源：public/index.html） ==================
const PAGE_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GitHub Actions 定时触发器</title>
<style>
  :root {
    --bg: #f4f6fb;
    --card: #ffffff;
    --text: #1e293b;
    --muted: #64748b;
    --faint: #94a3b8;
    --primary: #4f46e5;
    --primary-hover: #4338ca;
    --primary-soft: #eef2ff;
    --border: #e2e8f0;
    --green: #16a34a;
    --green-soft: #f0fdf4;
    --amber: #d97706;
    --amber-soft: #fffbeb;
    --red: #dc2626;
    --red-soft: #fef2f2;
    --shadow: 0 1px 3px rgba(15, 23, 42, .08), 0 1px 2px rgba(15, 23, 42, .04);
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
    font-size: 14px;
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  .container { max-width: 920px; margin: 0 auto; padding: 24px 16px 64px; }

  /* ---------- 顶部 ---------- */
  header.page {
    display: flex; align-items: flex-start; justify-content: space-between;
    gap: 16px; flex-wrap: wrap; margin-bottom: 20px;
  }
  header.page h1 { font-size: 20px; margin: 0 0 4px; display: flex; align-items: center; gap: 8px; }
  header.page .sub { color: var(--muted); font-size: 13px; max-width: 640px; }
  .head-actions { display: flex; gap: 8px; flex-shrink: 0; }

  /* ---------- 按钮 ---------- */
  .btn {
    appearance: none; border: 1px solid var(--border); background: var(--card);
    color: var(--text); border-radius: 8px; padding: 7px 14px; font-size: 13px;
    cursor: pointer; transition: all .15s ease; display: inline-flex; align-items: center; gap: 6px;
  }
  .btn:hover { border-color: #cbd5e1; background: #f8fafc; }
  .btn:disabled { opacity: .55; cursor: not-allowed; }
  .btn.primary { background: var(--primary); border-color: var(--primary); color: #fff; font-weight: 500; }
  .btn.primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); }
  .btn.danger-ghost { color: var(--red); }
  .btn.danger-ghost:hover { background: var(--red-soft); border-color: #fecaca; }
  .btn.sm { padding: 4px 10px; font-size: 12px; border-radius: 7px; }
  .btn.ghost { border-color: transparent; background: transparent; color: var(--primary); }
  .btn.ghost:hover { background: var(--primary-soft); }

  /* ---------- 统计卡 ---------- */
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 20px; }
  .stat {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px;
    padding: 14px 16px; box-shadow: var(--shadow);
  }
  .stat .num { font-size: 22px; font-weight: 700; line-height: 1.2; }
  .stat .label { color: var(--muted); font-size: 12px; margin-top: 2px; }
  .stat.ok .num { color: var(--green); }
  .stat.bad .num { color: var(--red); }

  /* ---------- 配置卡片 ---------- */
  #list { display: flex; flex-direction: column; gap: 12px; }
  .cfg {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px;
    padding: 16px; box-shadow: var(--shadow);
  }
  .cfg .top { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .cfg .title { font-weight: 600; font-size: 15px; display: flex; align-items: center; gap: 8px; min-width: 0; }
  .cfg .title .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cfg .spacer { flex: 1; }
  .cfg .actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .cfg .meta {
    display: flex; gap: 6px 18px; flex-wrap: wrap; margin-top: 10px;
    color: var(--muted); font-size: 12.5px;
  }
  .cfg .meta b { color: var(--text); font-weight: 500; word-break: break-all; }
  .cfg .foot { display: flex; gap: 6px 18px; flex-wrap: wrap; margin-top: 10px; font-size: 12.5px; color: var(--muted); }
  .badge {
    display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px;
    border-radius: 999px; font-size: 11.5px; font-weight: 500;
  }
  .badge.on  { color: var(--green); background: var(--green-soft); border: 1px solid #bbf7d0; }
  .badge.off { color: var(--faint); background: #f1f5f9; border: 1px solid var(--border); }
  .badge.err { color: var(--red); background: var(--red-soft); border: 1px solid #fecaca; cursor: help; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
  .dot.g { background: var(--green); } .dot.r { background: var(--red); } .dot.y { background: var(--amber); } .dot.n { background: #cbd5e1; }
  .empty {
    text-align: center; color: var(--muted); padding: 48px 0; border: 1px dashed var(--border);
    border-radius: 12px; background: rgba(255,255,255,.5);
  }

  /* ---------- 登录 ---------- */
  #login-view { min-height: 90vh; display: flex; align-items: center; justify-content: center; }
  .login-card {
    background: var(--card); border: 1px solid var(--border); border-radius: 16px;
    box-shadow: var(--shadow); padding: 36px 32px; width: 360px; max-width: 92vw; text-align: center;
  }
  .login-card h1 { font-size: 18px; margin: 0 0 6px; }
  .login-card p { color: var(--muted); font-size: 13px; margin: 0 0 20px; }
  .login-card input { width: 100%; margin-bottom: 12px; }
  .login-card .err { color: var(--red); font-size: 12.5px; min-height: 18px; margin-bottom: 8px; }

  /* ---------- 表单 ---------- */
  input[type=text], input[type=password], select {
    width: 100%; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px;
    font-size: 13.5px; font-family: inherit; color: var(--text); background: #fff; outline: none;
    transition: border-color .15s;
  }
  input:focus, select:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(79, 70, 229, .12); }
  .field { margin-bottom: 14px; }
  .field label { display: block; font-size: 12.5px; color: var(--muted); margin-bottom: 5px; font-weight: 500; }
  .row { display: flex; gap: 10px; }
  .row > * { flex: 1; }
  .inline-btn { display: flex; gap: 8px; align-items: center; }
  .hint { font-size: 12px; color: var(--faint); margin-top: 4px; }
  .checkbox-line { display: flex; align-items: center; gap: 8px; font-size: 13.5px; cursor: pointer; }
  .checkbox-line input { width: auto; accent-color: var(--primary); }
  .seg { display: flex; background: #eef2f7; border-radius: 9px; padding: 3px; gap: 3px; }
  .seg-btn { flex: 1; border: none; background: transparent; padding: 7px 0; border-radius: 7px; font-size: 13px; cursor: pointer; color: var(--muted); font-family: inherit; transition: all .15s; }
  .seg-btn.active { background: #fff; color: var(--text); font-weight: 500; box-shadow: var(--shadow); }

  /* ---------- dialog ---------- */
  dialog {
    border: none; border-radius: 14px; padding: 0; width: 480px; max-width: 94vw;
    box-shadow: 0 20px 50px rgba(15, 23, 42, .25);
  }
  dialog::backdrop { background: rgba(15, 23, 42, .45); }
  .dialog-head {
    padding: 16px 20px; border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between;
  }
  .dialog-head h2 { margin: 0; font-size: 15.5px; }
  .dialog-body { padding: 20px; }
  .dialog-foot {
    padding: 14px 20px; border-top: 1px solid var(--border);
    display: flex; justify-content: flex-end; gap: 8px;
  }
  .icon-btn { border: none; background: none; font-size: 18px; cursor: pointer; color: var(--faint); padding: 2px 6px; border-radius: 6px; }
  .icon-btn:hover { background: #f1f5f9; color: var(--text); }

  /* ---------- toast ---------- */
  #toasts { position: fixed; right: 16px; bottom: 16px; display: flex; flex-direction: column; gap: 8px; z-index: 99; }
  .toast {
    background: #1e293b; color: #fff; padding: 10px 16px; border-radius: 10px;
    font-size: 13px; box-shadow: 0 8px 24px rgba(15,23,42,.25); max-width: 340px;
    animation: slide-in .2s ease;
  }
  .toast.ok { background: #14532d; }
  .toast.err { background: #7f1d1d; }
  @keyframes slide-in { from { transform: translateY(8px); opacity: 0; } to { transform: none; opacity: 1; } }

  .loading { text-align: center; color: var(--faint); padding: 40px 0; }

  @media (max-width: 560px) {
    .stats { grid-template-columns: 1fr; }
    .row { flex-direction: column; }
  }
</style>
</head>
<body>

<!-- 登录视图 -->
<div id="login-view" hidden>
  <div class="login-card">
    <h1>🔐 GitHub Actions 定时触发器</h1>
    <p>请输入管理密码（服务端 ACCESS_PASSWORD）</p>
    <input type="password" id="login-pwd" placeholder="访问密码" autocomplete="current-password">
    <div class="err" id="login-err"></div>
    <button class="btn primary" id="login-btn" style="width:100%;justify-content:center;">进 入</button>
  </div>
</div>

<!-- 主视图 -->
<div id="app-view" hidden>
  <div class="container">
    <header class="page">
      <div>
        <h1>⚙️ GitHub Actions 定时触发器</h1>
        <div class="sub">
          通过 Cloudflare Cron（每 5 分钟检查）按 cron 表达式调用 GitHub <code>workflow_dispatch</code> API，
          弥补 GitHub 原生 schedule 定时器的延迟与漂移。所有 cron 均以 <b>UTC</b> 计算，与 GitHub 一致。
        </div>
      </div>
      <div class="head-actions">
        <button class="btn" id="btn-tokens">🔑 账号管理</button>
        <button class="btn primary" id="btn-add">＋ 添加工作流</button>
        <button class="btn" id="btn-logout">退出</button>
      </div>
    </header>

    <div class="stats">
      <div class="stat"><div class="num" id="st-total">0</div><div class="label">工作流配置</div></div>
      <div class="stat ok"><div class="num" id="st-enabled">0</div><div class="label">启用中</div></div>
      <div class="stat bad"><div class="num" id="st-errors">0</div><div class="label">最近触发出错</div></div>
    </div>

    <div id="list"><div class="loading">加载中…</div></div>
  </div>
</div>

<!-- 添加工作流对话框 -->
<dialog id="token-dialog">
  <div class="dialog-head">
    <h2>GitHub 账号（Token）管理</h2>
    <button class="icon-btn" id="token-close" title="关闭">✕</button>
  </div>
  <div class="dialog-body">
    <div class="hint" style="margin-bottom:12px;">
      为每个 GitHub 账号添加一个 Token。不同账号的仓库（如 <code>nxcoom/…</code> 与 <code>nslooks/…</code>）必须用各自账号的 Token 触发。
      Token 加密保存在 Worker 的 KV 中，列表中只显示脱敏后的前缀和后缀。
    </div>
    <div id="token-list"></div>
    <div class="field" style="margin-top:16px;">
      <label for="tk-name">账号名称</label>
      <input type="text" id="tk-name" placeholder="例如：nxcoom 主账号 / nslooks 续期号">
    </div>
    <div class="field">
      <label for="tk-token">GitHub Token</label>
      <input type="password" id="tk-token" placeholder="ghp_… / gho_… / github_pat_…">
      <div class="hint">fine-grained token 需勾选对应仓库 Actions: Read and write；classic token 需 repo + workflow</div>
    </div>
  </div>
  <div class="dialog-foot">
    <button type="button" class="btn primary" id="tk-add">添加账号</button>
    <button type="button" class="btn" id="token-done">完成</button>
  </div>
</dialog>

<dialog id="add-dialog">
  <div class="dialog-head">
    <h2 id="dialog-title">添加工作流</h2>
    <button class="icon-btn" id="add-close" title="关闭">✕</button>
  </div>
  <form id="add-form" method="dialog">
    <div class="dialog-body">
      <div class="field">
        <label for="f-name">名称（可选，默认用 仓库 · 工作流）</label>
        <input type="text" id="f-name" placeholder="例如：每日数据同步">
      </div>
      <div class="field">
        <label for="f-token">GitHub 账号（用哪个 Token 触发）</label>
        <select id="f-token"><option value="">加载中…</option></select>
        <div class="hint">不同仓库属于不同 GitHub 账号，需选对应 Token；默认用 Worker 环境变量的 Token</div>
      </div>
      <div class="field">
        <label for="f-repo">仓库（owner/repo，也可直接粘贴仓库 URL）</label>
        <div class="inline-btn">
          <input type="text" id="f-repo" placeholder="octocat/hello-world" required>
          <button type="button" class="btn" id="btn-fetch-workflows">获取工作流</button>
        </div>
        <div class="hint">点击「获取工作流」自动列出该仓库支持手动触发的 workflows</div>
      </div>
      <div class="field">
        <label for="f-workflow-select">工作流（workflow_dispatch 触发器必备）</label>
        <select id="f-workflow-select">
          <option value="">— 请先填写仓库并点击「获取工作流」 —</option>
          <option value="__manual__">手动输入文件名…</option>
        </select>
        <input type="text" id="f-workflow-text" placeholder="deploy.yml" hidden style="margin-top:8px;">
      </div>
      <div class="row">
        <div class="field">
          <label for="f-ref">分支 / 标签（ref）</label>
          <input type="text" id="f-ref" value="main" placeholder="main" required>
        </div>
        <div class="field">
          <label>触发方式</label>
          <div class="seg" id="mode-seg">
            <button type="button" class="seg-btn active" data-mode="cron">按 cron 定时</button>
            <button type="button" class="seg-btn" data-mode="interval">简单间隔</button>
          </div>
        </div>
      </div>
      <div id="cron-fields">
        <div class="field">
          <label for="f-cron-preset">定时规则（cron，UTC）</label>
          <select id="f-cron-preset">
            <option value="*/5 * * * *">每 5 分钟</option>
            <option value="*/10 * * * *">每 10 分钟</option>
            <option value="*/15 * * * *">每 15 分钟</option>
            <option value="*/30 * * * *">每 30 分钟</option>
            <option value="0 * * * *">每小时整点</option>
            <option value="0 */2 * * *">每 2 小时</option>
            <option value="0 9 * * *" selected>每天 09:00 UTC</option>
            <option value="0 0 * * *">每天 00:00 UTC</option>
            <option value="0 9 * * 1">每周一 09:00 UTC</option>
            <option value="__custom__">自定义…</option>
          </select>
        </div>
        <div class="field" id="cron-custom-wrap" hidden>
          <label for="f-cron-custom">自定义 cron 表达式（分 时 日 月 周）</label>
          <input type="text" id="f-cron-custom" placeholder="例如：30 8 * * 1-5（工作日 08:30）">
          <div class="hint">支持 * , - / ；字段含义：分(0-59) 时(0-23) 日(1-31) 月(1-12) 周(0-7)</div>
        </div>
      </div>
      <div id="interval-fields" hidden>
        <div class="row">
          <div class="field">
            <label for="f-interval-num">每隔多少</label>
            <input type="number" id="f-interval-num" min="1" step="1" value="30">
          </div>
          <div class="field">
            <label for="f-interval-unit">时间单位</label>
            <select id="f-interval-unit">
              <option value="1">分钟</option>
              <option value="60">小时</option>
              <option value="1440">天</option>
            </select>
          </div>
        </div>
        <div class="hint" style="margin-top:-6px;">例如：数值 2 + 单位「天」 = 每 2 天触发一次。到点后 5 分钟内触发（Worker 每 5 分钟检查一次）。</div>
      </div>
      <div class="field">
        <label class="checkbox-line"><input type="checkbox" id="f-enabled" checked> 添加后立即启用定时触发</label>
      </div>
    </div>
    <div class="dialog-foot">
      <button type="button" class="btn" id="add-cancel">取消</button>
      <button type="submit" class="btn primary" id="add-submit">添加</button>
    </div>
  </form>
</dialog>

<div id="toasts"></div>

<script>
(function () {
  'use strict';
  var TOKEN_KEY = 'gat_access';
  var token = localStorage.getItem(TOKEN_KEY) || '';

  var $ = function (sel) { return document.querySelector(sel); };
  var loginView = $('#login-view'), appView = $('#app-view'), listEl = $('#list');
  var configs = [];
  var tokens = [];

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function showToast(msg, type) {
    var t = document.createElement('div');
    t.className = 'toast ' + (type || '');
    t.textContent = msg;
    $('#toasts').appendChild(t);
    setTimeout(function () { t.remove(); }, 4200);
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (e) { return iso; }
  }
  function fmtRel(iso) {
    if (!iso) return '';
    var diff = Date.now() - new Date(iso).getTime();
    if (diff < 0) return '';
    var m = Math.floor(diff / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟前';
    var h = Math.floor(m / 60);
    if (h < 24) return h + ' 小时前';
    return Math.floor(h / 24) + ' 天前';
  }

  // 把仓库输入宽容解析为 owner/repo（与后端同规则的前端版）
  function parseRepoInput(raw) {
    var s = String(raw || '').trim();
    var m = s.match(/github\.com[/:]([^\/]+)\/([^\/#?]+)/i);
    if (m) s = m[1] + '/' + m[2];
    s = s.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    var parts = s.split('/');
    if (parts.length < 2) return null;
    var repo = parts[0] + '/' + parts[1];
    return /^[A-Za-z0-9_.\-]+\/[A-Za-z0-9_.\-]+$/.test(repo) ? repo : null;
  }

  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Access-Token': token,
        ...(opts.headers || {})
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) {
          showLogin('密码错误或已失效，请重新输入');
          throw new Error(data.error || '未授权');
        }
        if (!res.ok) throw new Error(data.error || ('请求失败 (HTTP ' + res.status + ')'));
        return data;
      });
    });
  }

  // ---------- 视图切换 ----------
  function showLogin(errMsg) {
    token = '';
    localStorage.removeItem(TOKEN_KEY);
    appView.hidden = true;
    loginView.hidden = false;
    $('#login-err').textContent = errMsg || '';
    $('#login-pwd').value = '';
    setTimeout(function () { $('#login-pwd').focus(); }, 30);
  }
  function showApp() {
    loginView.hidden = true;
    appView.hidden = false;
    loadConfigs();
  }

  // ---------- 数据 ----------
  function loadConfigs() {
    listEl.innerHTML = '<div class="loading">加载中…</div>';
    Promise.all([api('/api/configs'), api('/api/tokens')]).then(function (res) {
      configs = res[0].configs || [];
      tokens = res[1].tokens || [];
      render();
    }).catch(function (e) {
      if (!e.message || e.message === 'unauthorized') return;
      listEl.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>';
    });
  }

  function fillTokenSelect(sel, value) {
    sel.innerHTML = tokens.map(function (t) {
      return '<option value="' + esc(t.id) + '">' + esc(t.name) + ' · ' + esc(t.masked) + '</option>';
    }).join('');
    sel.value = value || '';
  }

  function render() {
    var total = configs.length;
    var enabled = configs.filter(function (c) { return c.enabled; }).length;
    var errors = configs.filter(function (c) { return c.lastRunStatus === 'error'; }).length;
    $('#st-total').textContent = total;
    $('#st-enabled').textContent = enabled;
    $('#st-errors').textContent = errors;

    if (!total) {
      listEl.innerHTML = '<div class="empty">还没有工作流配置。<br>点击右上角「＋ 添加工作流」开始，<br>例如给某个原本用 schedule 的仓库配置更可靠的定时触发。</div>';
      return;
    }

    listEl.innerHTML = configs.map(function (c) {
      var dot = c.enabled ? (c.lastRunStatus === 'error' ? 'r' : 'g') : 'n';
      var badge = c.enabled
        ? '<span class="badge on">启用中</span>'
        : '<span class="badge off">已暂停</span>';
      var lastBadge = '';
      if (c.lastRunStatus === 'dispatched') lastBadge = '<span class="badge on" title="已成功提交给 GitHub">✓ 已触发</span>';
      else if (c.lastRunStatus === 'error') {
        lastBadge = '<span class="badge err" title="' + esc(c.lastRunError || '触发失败') + '">✗ 出错（悬停查看）</span>';
      }
      return (
        '<div class="cfg" data-id="' + esc(c.id) + '">' +
          '<div class="top">' +
            '<div class="title"><span class="dot ' + dot + '"></span><span class="name">' + esc(c.name) + '</span>' + badge + '</div>' +
            '<div class="spacer"></div>' +
            '<div class="actions">' +
              '<button class="btn sm primary" data-act="run">▶ 立即运行</button>' +
              '<button class="btn sm" data-act="edit">✎ 编辑</button>' +
              '<button class="btn sm" data-act="toggle">' + (c.enabled ? '⏸ 暂停' : '▶ 启用') + '</button>' +
              '<button class="btn sm danger-ghost" data-act="delete">🗑 删除</button>' +
            '</div>' +
          '</div>' +
          '<div class="meta">' +
            '<span>仓库 <b>' + esc(c.repo) + '</b></span>' +
            '<span>工作流 <b>' + esc(c.workflow) + '</b></span>' +
            '<span>ref <b>' + esc(c.ref) + '</b></span>' +
            '<span>账号 <b>' + esc(c.tokenName || '默认') + '</b></span>' +
            (c.mode === 'interval'
              ? '<span>间隔 <b>' + esc(fmtInterval(c.intervalMinutes || 0)) + '</b></span>'
              : '<span>cron <b>' + esc(c.cron) + '</b></span>') +
          '</div>' +
          '<div class="foot">' +
            '<span>⏰ 下次运行 <b>' + esc(fmtTime(c.nextRunAt)) + '</b></span>' +
            '<span>🔥 上次触发 <b>' + esc(fmtTime(c.lastRunAt)) + '</b>' +
              (c.lastRunAt ? ' (' + esc(fmtRel(c.lastRunAt)) + ') ' : '') + lastBadge + '</span>' +
          '</div>' +
        '</div>'
      );
    }).join('');
  }

  // ---------- 列表操作（事件委托） ----------
  listEl.addEventListener('click', function (ev) {
    var btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    var card = btn.closest('.cfg');
    var id = card.getAttribute('data-id');
    var cfg = configs.find(function (c) { return c.id === id; });
    if (!cfg) return;
    var act = btn.getAttribute('data-act');

    if (act === 'run') {
      btn.disabled = true; btn.textContent = '⏳ 触发中…';
      api('/api/configs/' + encodeURIComponent(id) + '/run', { method: 'POST' })
        .then(function () {
          showToast('已提交触发：' + cfg.repo + ' · ' + cfg.workflow + '，可到 GitHub Actions 页面查看运行', 'ok');
          loadConfigs();
        })
        .catch(function (e) { showToast(e.message, 'err'); btn.disabled = false; btn.textContent = '▶ 立即运行'; });
    } else if (act === 'edit') {
      openEdit(cfg);
    } else if (act === 'toggle') {
      btn.disabled = true;
      api('/api/configs/' + encodeURIComponent(id) + '/toggle', { method: 'POST' })
        .then(function () { loadConfigs(); })
        .catch(function (e) { showToast(e.message, 'err'); btn.disabled = false; });
    } else if (act === 'delete') {
      if (!confirm('确定删除「' + cfg.name + '」？\n（仅删除本触发器配置，不影响 GitHub 上的仓库）')) return;
      btn.disabled = true;
      api('/api/configs/' + encodeURIComponent(id), { method: 'DELETE' })
        .then(function () { showToast('已删除', 'ok'); loadConfigs(); })
        .catch(function (e) { showToast(e.message, 'err'); btn.disabled = false; });
    }
  });

  // ---------- 登录 ----------
  function doLogin() {
    var pwd = $('#login-pwd').value;
    if (!pwd) { $('#login-err').textContent = '请输入密码'; return; }
    token = pwd;
    $('#login-btn').disabled = true;
    api('/api/configs')
      .then(function () { localStorage.setItem(TOKEN_KEY, pwd); $('#login-btn').disabled = false; showApp(); })
      .catch(function (e) {
        $('#login-btn').disabled = false;
        if (e.message && e.message !== '未授权') $('#login-err').textContent = e.message;
        else $('#login-err').textContent = '密码错误';
      });
  }
  $('#login-btn').addEventListener('click', doLogin);
  $('#login-pwd').addEventListener('keydown', function (e) { if (e.key === 'Enter') doLogin(); });
  $('#btn-logout').addEventListener('click', function () { showLogin(); });

  // ---------- 添加 / 编辑工作流 ----------
  var dialog = $('#add-dialog');
  var editingId = null;   // null = 添加模式；否则为编辑的配置 id
  var formMode = 'cron';  // 'cron' | 'interval'

  var wfSelect = $('#f-workflow-select'), wfText = $('#f-workflow-text');
  wfSelect.addEventListener('change', function () {
    wfText.hidden = wfSelect.value !== '__manual__';
    if (!wfText.hidden) wfText.focus();
  });

  var cronPreset = $('#f-cron-preset'), cronCustomWrap = $('#cron-custom-wrap');
  cronPreset.addEventListener('change', function () {
    cronCustomWrap.hidden = cronPreset.value !== '__custom__';
    if (!cronCustomWrap.hidden) $('#f-cron-custom').focus();
  });

  function setFormMode(mode) {
    formMode = mode;
    var btns = document.querySelectorAll('#mode-seg .seg-btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].getAttribute('data-mode') === mode);
    }
    $('#cron-fields').hidden = mode !== 'cron';
    $('#interval-fields').hidden = mode !== 'interval';
  }
  var modeBtns = document.querySelectorAll('#mode-seg .seg-btn');
  for (var i = 0; i < modeBtns.length; i++) {
    (function (b) {
      b.addEventListener('click', function () { setFormMode(b.getAttribute('data-mode')); });
    })(modeBtns[i]);
  }

  // 分钟数 → 人类可读
  function fmtInterval(minutes) {
    if (minutes % 1440 === 0) return '每 ' + (minutes / 1440) + ' 天';
    if (minutes % 60 === 0) return '每 ' + (minutes / 60) + ' 小时';
    return '每 ' + minutes + ' 分钟';
  }
  // 分钟数 → [数值, 单位]（编辑表单回填用）
  function toNumUnit(minutes) {
    if (minutes % 1440 === 0) return [minutes / 1440, '1440'];
    if (minutes % 60 === 0) return [minutes / 60, '60'];
    return [minutes, '1'];
  }

  function clearForm() {
    $('#f-name').value = '';
    $('#f-repo').value = '';
    wfSelect.innerHTML = '<option value="">— 请先填写仓库并点击「获取工作流」 —</option><option value="__manual__">手动输入文件名…</option>';
    wfText.value = '';
    wfText.hidden = true;
    $('#f-ref').value = 'main';
    fillTokenSelect($('#f-token'), '');
    cronPreset.value = '0 9 * * *';
    cronCustomWrap.hidden = true;
    $('#f-cron-custom').value = '';
    $('#f-interval-num').value = '30';
    $('#f-interval-unit').value = '1';
    $('#f-enabled').checked = true;
    setFormMode('cron');
  }

  function openAdd() {
    editingId = null;
    clearForm();
    $('#dialog-title').textContent = '添加工作流';
    $('#add-submit').textContent = '添加';
    dialog.showModal();
  }

  function openEdit(cfg) {
    editingId = cfg.id;
    clearForm();
    $('#f-name').value = cfg.name || '';
    $('#f-repo').value = cfg.repo || '';
    // 编辑时直接手动填充文件名，避免每次都拉工作流列表
    wfSelect.value = '__manual__';
    wfText.hidden = false;
    wfText.value = cfg.workflow || '';
    $('#f-ref').value = cfg.ref || 'main';
    fillTokenSelect($('#f-token'), cfg.tokenId || '');
    if (cfg.mode === 'interval') {
      setFormMode('interval');
      var nu = toNumUnit(cfg.intervalMinutes || 1440);
      $('#f-interval-num').value = nu[0];
      $('#f-interval-unit').value = nu[1];
    } else {
      setFormMode('cron');
      var expr = cfg.cron || '';
      var hit = false;
      for (var j = 0; j < cronPreset.options.length; j++) {
        if (cronPreset.options[j].value === expr) { hit = true; break; }
      }
      cronPreset.value = hit ? expr : '__custom__';
      cronCustomWrap.hidden = hit;
      $('#f-cron-custom').value = expr;
    }
    $('#f-enabled').checked = cfg.enabled !== false;
    $('#dialog-title').textContent = '编辑工作流';
    $('#add-submit').textContent = '保存';
    dialog.showModal();
  }

  $('#btn-add').addEventListener('click', openAdd);
  $('#add-close').addEventListener('click', function () { dialog.close(); });
  $('#add-cancel').addEventListener('click', function () { dialog.close(); });

  $('#btn-fetch-workflows').addEventListener('click', function () {
    var repo = parseRepoInput($('#f-repo').value);
    if (!repo) { showToast('请填写有效的仓库（owner/repo 或 GitHub URL）', 'err'); return; }
    $('#f-repo').value = repo;
    var btn = this;
    btn.disabled = true; btn.textContent = '获取中…';
    api('/api/workflows?repo=' + encodeURIComponent(repo) + '&tokenId=' + encodeURIComponent($('#f-token').value || ''))
      .then(function (data) {
        var list = (data.workflows || []).filter(function (w) { return w.state === 'active'; });
        if (!list.length) {
          showToast('该仓库没有处于启用状态的工作流（或均未启用 workflow_dispatch）', 'err');
          return;
        }
        var html = list.map(function (w) {
          var file = w.path.split('/').pop();
          return '<option value="' + esc(file) + '">' + esc(w.name + '（' + file + '）') + '</option>';
        }).join('');
        wfSelect.innerHTML = html + '<option value="__manual__">手动输入文件名…</option>';
        wfSelect.selectedIndex = 0;
        wfText.hidden = true;
        showToast('已获取 ' + list.length + ' 个工作流，请在下拉框中选择', 'ok');
      })
      .catch(function (e) { showToast(e.message, 'err'); })
      .finally(function () { btn.disabled = false; btn.textContent = '获取工作流'; });
  });

  $('#add-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var repo = parseRepoInput($('#f-repo').value);
    if (!repo) { showToast('仓库格式无效，应为 owner/repo', 'err'); return; }
    var workflow = wfSelect.value === '__manual__' ? wfText.value.trim() : wfSelect.value;
    if (!workflow) { showToast('请选择或填写工作流文件名', 'err'); return; }

    var body = {
      name: $('#f-name').value.trim(),
      repo: repo,
      workflow: workflow,
      ref: $('#f-ref').value.trim() || 'main',
      tokenId: $('#f-token').value || '',
      enabled: $('#f-enabled').checked,
      mode: formMode
    };
    if (formMode === 'interval') {
      var num = parseInt($('#f-interval-num').value, 10);
      var unit = parseInt($('#f-interval-unit').value, 10);
      if (!num || num < 1) { showToast('请填写间隔数值', 'err'); return; }
      body.intervalMinutes = num * unit;
      if (body.intervalMinutes < 5) { showToast('间隔最小 5 分钟', 'err'); return; }
    } else {
      body.cron = cronPreset.value === '__custom__' ? $('#f-cron-custom').value.trim() : cronPreset.value;
      if (!body.cron) { showToast('请填写 cron 表达式', 'err'); return; }
    }

    var btn = $('#add-submit');
    btn.disabled = true; btn.textContent = '提交中…';
    var req = editingId
      ? api('/api/configs/' + encodeURIComponent(editingId), { method: 'PUT', body: body })
      : api('/api/configs', { method: 'POST', body: body });
    req.then(function () {
      dialog.close();
      showToast(editingId ? '已保存（从下一个匹配时间开始生效）' : '添加成功（到下一个设定时间才触发）', 'ok');
      loadConfigs();
    }).catch(function (e) {
      showToast(e.message, 'err');
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = editingId ? '保存' : '添加';
    });
  });

  // ---------- Token 管理 ----------
  function renderTokens() {
    if (!tokens.length) {
      $('#token-list').innerHTML = '<div class="empty">还没有自定义账号。默认使用 Worker 环境变量 GITHUB_TOKEN。</div>';
      return;
    }
    $('#token-list').innerHTML = tokens.map(function (t) {
      return '<div class="cfg" style="margin-bottom:8px;">' +
        '<div class="top"><div class="title"><span class="name">' + esc(t.name) + '</span></div>' +
        '<div class="actions"><button class="btn sm danger-ghost" data-tk-del="' + esc(t.id) + '">🗑 删除</button></div></div>' +
        '<div class="meta"><span>Token <b>' + esc(t.masked) + '</b></span></div></div>';
    }).join('');
  }
  $('#btn-tokens').addEventListener('click', function () {
    renderTokens();
    $('#token-dialog').showModal();
  });
  $('#token-close').addEventListener('click', function () { $('#token-dialog').close(); });
  $('#token-done').addEventListener('click', function () {
    $('#token-dialog').close();
    loadConfigs();
  });
  $('#token-list').addEventListener('click', function (ev) {
    var btn = ev.target.closest('button[data-tk-del]');
    if (!btn || !confirm('确定删除该账号？引用它的工作流将回退到默认 Token。')) return;
    api('/api/tokens/' + encodeURIComponent(btn.getAttribute('data-tk-del')), { method: 'DELETE' })
      .then(function () { return api('/api/tokens'); })
      .then(function (data) { tokens = data.tokens || []; renderTokens(); loadConfigs(); })
      .catch(function (e) { showToast(e.message, 'err'); });
  });
  $('#tk-add').addEventListener('click', function () {
    var name = $('#tk-name').value.trim(), token = $('#tk-token').value.trim();
    if (!name || !token) { showToast('请填写账号名称和 Token', 'err'); return; }
    var btn = this; btn.disabled = true;
    api('/api/tokens', { method: 'POST', body: { name: name, token: token } })
      .then(function () {
        $('#tk-name').value = ''; $('#tk-token').value = '';
        return api('/api/tokens');
      })
      .then(function (data) { tokens = data.tokens || []; renderTokens(); loadConfigs(); showToast('账号已添加', 'ok'); })
      .catch(function (e) { showToast(e.message, 'err'); })
      .finally(function () { btn.disabled = false; });
  });

  // ---------- 启动 ----------
  if (token) {
    // 尝试用保存的密码自动登录
    api('/api/configs').then(showApp).catch(function () { /* 401 时已切到登录视图 */ });
  } else {
    showLogin();
  }
})();
</script>
</body>
</html>
`;

// ==================== Worker 入口（源：src/index.js） ===================
// Cloudflare Worker 入口：
// - fetch：托管前端页面 + /api/* 接口（前端页面来自 public/index.html，构建时内联）
// - scheduled：按 wrangler.toml 的 crons 定期运行，比对每个配置的 cron 表达式，
//   到期则调用 GitHub workflow_dispatch API 触发工作流。

const CONFIGS_KEY = 'configs';
const TOKENS_KEY = 'tokens';

// ---------- 通用 ----------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function errRes(message, status = 400) {
  return json({ error: message }, status);
}

function readToken(request) {
  const h = request.headers.get('x-access-token');
  if (h) return h.trim();
  const auth = request.headers.get('authorization');
  if (auth) return auth.replace(/^Bearer\s+/i, '').trim();
  return '';
}

function checkAuth(request, env) {
  if (!env.ACCESS_PASSWORD) {
    return { ok: false, status: 503, error: '服务端未设置 ACCESS_PASSWORD，请先运行 wrangler secret put ACCESS_PASSWORD' };
  }
  const token = readToken(request);
  if (!token || token !== env.ACCESS_PASSWORD) {
    return { ok: false, status: 401, error: '访问密码错误' };
  }
  return { ok: true };
}

// ---------- KV 存取 ----------

async function readConfigs(env) {
  const raw = await env.CONFIG_KV.get(CONFIGS_KEY);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function writeConfigs(env, configs) {
  await env.CONFIG_KV.put(CONFIGS_KEY, JSON.stringify(configs));
}

// ---------- GitHub Token 存取 (支持多账号) ----------
async function readTokens(env) {
  const raw = await env.CONFIG_KV.get(TOKENS_KEY);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function writeTokens(env, tokens) {
  await env.CONFIG_KV.put(TOKENS_KEY, JSON.stringify(tokens));
}

function maskToken(token) {
  if (!token) return '（未设置）';
  if (token.length <= 14) return token.slice(0, 4) + '…';
  return token.slice(0, 10) + '…' + token.slice(-4);
}

// 默认 token 来自 Worker 环境变量 GITHUB_TOKEN；其余来自 KV
function listTokens(env, tokens) {
  const list = [{
    id: '',
    name: '默认（Worker 环境变量）',
    masked: maskToken(env.GITHUB_TOKEN),
    isDefault: true,
  }];
  for (const t of tokens) {
    list.push({ id: t.id, name: t.name, masked: maskToken(t.token), isDefault: false });
  }
  return list;
}

function resolveToken(env, tokens, tokenId) {
  if (!tokenId || tokenId === 'default') {
    return {
      token: env.GITHUB_TOKEN || '',
      name: '默认',
      error: env.GITHUB_TOKEN ? '' : '服务端未设置默认 GITHUB_TOKEN（请配置 Worker secret）',
    };
  }
  const t = tokens.find((x) => x.id === tokenId);
  if (!t) return { token: '', name: '', error: '所选 GitHub Token 不存在（可能已被删除）' };
  return { token: t.token, name: t.name, error: '' };
}

function stripInternal(config) {
  const { lastRunSlot, ...rest } = config;
  return rest;
}

// ---------- 输入解析 / 校验 ----------

// 宽容解析仓库输入：支持 owner/repo、完整 GitHub URL、.git 后缀
function parseRepoInput(raw) {
  let s = String(raw || '').trim();
  const urlMatch = s.match(/github\.com[/:]([^/]+)\/([^/#?]+)/i);
  if (urlMatch) s = `${urlMatch[1]}/${urlMatch[2]}`;
  s = s.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = s.split('/');
  if (parts.length < 2) return null;
  const repo = `${parts[0]}/${parts[1]}`;
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : null;
}

// 只保留工作流文件名（GitHub dispatch API 接受文件名，如 deploy.yml）
function workflowBasename(raw) {
  const s = String(raw || '').trim().replace(/\\/g, '/');
  const base = s.split('/').pop();
  return base && /^[A-Za-z0-9._-]+\.ya?ml$/i.test(base) ? base : null;
}

// 把分钟数转成人类可读描述（用于默认名称与展示）
function humanInterval(minutes) {
  if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

function validateInput(body) {
  const repo = parseRepoInput(body.repo);
  if (!repo) return { error: '仓库格式无效，应为 owner/repo' };

  const workflow = workflowBasename(body.workflow);
  if (!workflow) return { error: '工作流文件名无效，应为 .yml/.yaml 文件（如 deploy.yml）' };

  const ref = String(body.ref || 'main').trim() || 'main';
  if (/\s/.test(ref)) return { error: '分支/标签名不能包含空格' };

  const tokenId = String(body.tokenId || '').trim();
  if (/\s/.test(tokenId)) return { error: 'tokenId 不能包含空格' };

  const mode = body.mode === 'interval' ? 'interval' : 'cron';
  let cron = '';
  let intervalMinutes;
  if (mode === 'interval') {
    const n = Number(body.intervalMinutes);
    if (!Number.isInteger(n) || n < 5 || n > 527040) {
      return { error: '间隔无效：最小 5 分钟，最大 366 天（527040 分钟）' };
    }
    intervalMinutes = n;
  } else {
    cron = String(body.cron || '').trim();
    try {
      parseCron(cron);
    } catch (e) {
      return { error: 'cron 表达式无效：' + (e?.message || e) };
    }
  }

  const defaultName =
    mode === 'interval' ? `${repo} · ${humanInterval(intervalMinutes)}` : `${repo} · ${workflow}`;
  const name = String(body.name || '').trim() || defaultName;
  const enabled = body.enabled !== false;
  return { value: { mode, name, repo, workflow, ref, cron, intervalMinutes, enabled, tokenId } };
}

// ---------- 定时触发 ----------

async function runScheduled(env, now = Date.now()) {
  if (!env.GITHUB_TOKEN) return;
  const configs = await readConfigs(env);
  if (!configs.length) return;

  const nowSlot = Math.floor(now / 60000);
  let changed = false;
  for (const config of configs) {
    if (!config.enabled) continue;

    // 计算本次应触发的槽 dueSlot；为 null 表示这一轮不需要触发
    let dueSlot = null;
    if (config.mode === 'interval') {
      // 简单间隔模式：距上次触发（或创建时刻）满 intervalMinutes 即到期。
      // 触发后以当前槽归位，停机错过多次也只补触发一次。
      const iv = Math.max(5, config.intervalMinutes || 5);
      const base = config.lastRunSlot ?? config.createdSlot ?? nowSlot;
      if (nowSlot >= base + iv) dueSlot = nowSlot;
    } else {
      // cron 模式：找“现在之前最近的应触发槽”。
      // createdSlot 之前的槽一律不补（添加/编辑后从下一个匹配时间开始，不立即执行），
      // lastRunSlot 记录已触发槽用于去重。
      let parsed;
      try {
        parsed = parseCron(config.cron);
      } catch {
        config.lastRunStatus = 'error';
        config.lastRunError = 'cron 表达式无效，已跳过';
        changed = true;
        continue;
      }
      const prev = prevMatchTs(now, parsed);
      if (prev && Math.max(config.lastRunSlot ?? 0, config.createdSlot ?? 0) < prev.slot) {
        dueSlot = prev.slot;
      }
    }
    if (dueSlot === null) continue;

    const tokens = await readTokens(env);
    const resolved = resolveToken(env, tokens, config.tokenId);
    let r;
    if (resolved.error) {
      r = { ok: false, status: 0, error: resolved.error };
    } else {
      r = await dispatchWorkflow(resolved.token, config.repo, config.workflow, config.ref);
    }
    config.lastRunSlot = dueSlot;
    config.lastRunAt = new Date().toISOString();
    config.lastRunStatus = r.ok ? 'dispatched' : 'error';
    config.lastRunError = r.ok ? undefined : r.error;
    changed = true;
  }

  if (changed) await writeConfigs(env, configs);
}

// ---------- 路由 ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/' || path === '/index.html') {
      return new Response(PAGE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }

    const auth = checkAuth(request, env);
    if (!auth.ok) return errRes(auth.error, auth.status);

    try {
      // 列出配置（附下次运行时间）
      if (path === '/api/configs' && request.method === 'GET') {
        const configs = await readConfigs(env);
        const tokens = await readTokens(env);
        const tokenNames = {};
        for (const t of listTokens(env, tokens)) tokenNames[t.id] = t.name;
        const now = Date.now();
        const nowSlot = Math.floor(now / 60000);
        return json({
          configs: configs.map((c) => {
            let nextRunAt = null;
            if (c.mode === 'interval') {
              const iv = Math.max(5, c.intervalMinutes || 5);
              const base = c.lastRunSlot ?? c.createdSlot ?? nowSlot;
              nextRunAt = new Date((base + iv) * 60000).toISOString();
            } else {
              try {
                nextRunAt = nextMatchTs(now, parseCron(c.cron))?.iso ?? null;
              } catch {
                nextRunAt = null;
              }
            }
            return { ...stripInternal(c), nextRunAt, tokenName: tokenNames[c.tokenId || ''] || '（已删除的 Token）' };
          }),
        });
      }

      // 添加配置
      if (path === '/api/configs' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const v = validateInput(body);
        if (v.error) return errRes(v.error, 400);

        const tokens = await readTokens(env);
        if (v.value.tokenId && !tokens.some((t) => t.id === v.value.tokenId)) {
          return errRes('所选 GitHub Token 不存在', 400);
        }
        const configs = await readConfigs(env);
        const dup = configs.some(
          (c) => c.repo === v.value.repo && c.workflow === v.value.workflow && c.ref === v.value.ref
        );
        if (dup) return errRes('已存在相同「仓库 + 工作流 + 分支」的配置', 409);

        // createdSlot：创建时刻的分钟槽。调度器不触发它之前的槽，
        // 因此添加后不会立即补触发，而是等下一个匹配时间。
        const config = {
          id: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
          createdSlot: Math.floor(Date.now() / 60000),
          ...v.value,
        };
        configs.push(config);
        await writeConfigs(env, configs);
        return json({ config: stripInternal(config) }, 201);
      }

      // ---------- GitHub Token 管理（多账号） ----------
      if (path === '/api/tokens' && request.method === 'GET') {
        const tokens = await readTokens(env);
        return json({ tokens: listTokens(env, tokens) });
      }

      if (path === '/api/tokens' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const name = String(body.name || '').trim();
        const token = String(body.token || '').trim();
        if (!name) return errRes('请填写账号名称', 400);
        if (!token) return errRes('请填写 GitHub Token', 400);
        if (!/^gh[pousr]_[A-Za-z0-9_]+$/.test(token) && !/^[A-Za-z0-9]{30,}$/.test(token)) {
          return errRes('Token 格式看起来不对（应类似 ghp_/gho_/github_pat_ 开头）', 400);
        }
        const tokens = await readTokens(env);
        const item = { id: crypto.randomUUID(), name, token };
        tokens.push(item);
        await writeTokens(env, tokens);
        return json({ token: { id: item.id, name: item.name, masked: maskToken(item.token), isDefault: false } }, 201);
      }

      const tokenAction = path.match(/^\/api\/tokens\/([A-Za-z0-9-]+)$/);
      if (tokenAction && request.method === 'DELETE') {
        const tid = tokenAction[1];
        const tokens = await readTokens(env);
        const idx = tokens.findIndex((t) => t.id === tid);
        if (idx === -1) return errRes('Token 不存在', 404);
        tokens.splice(idx, 1);
        await writeTokens(env, tokens);
        // 引用该 token 的配置回退到默认 token，避免触发失败
        const configs = await readConfigs(env);
        let changed = false;
        for (const c of configs) {
          if (c.tokenId === tid) { c.tokenId = ''; changed = true; }
        }
        if (changed) await writeConfigs(env, configs);
        return json({ ok: true });
      }

      // 拉取仓库工作流列表（供前端下拉选择）
      if (path === '/api/workflows' && request.method === 'GET') {
        if (!env.GITHUB_TOKEN) {
          return errRes('服务端未设置 GITHUB_TOKEN，请先运行 wrangler secret put GITHUB_TOKEN', 503);
        }
        const repo = parseRepoInput(url.searchParams.get('repo'));
        if (!repo) return errRes('仓库格式无效，应为 owner/repo', 400);
        const tokens = await readTokens(env);
        const resolved = resolveToken(env, tokens, url.searchParams.get('tokenId') || '');
        if (resolved.error) return errRes(resolved.error, 400);
        const r = await listWorkflows(resolved.token, repo);
        if (!r.ok) return errRes(`GitHub API 错误 (${r.status}): ${r.error}`, r.status === 404 ? 404 : 502);
        return json({ workflows: r.workflows });
      }

      // /api/configs/:id 与 /api/configs/:id/(run|toggle)
      const plain = path.match(/^\/api\/configs\/([A-Za-z0-9-]+)$/);
      const action = path.match(/^\/api\/configs\/([A-Za-z0-9-]+)\/(run|toggle)$/);
      const id = plain?.[1] ?? action?.[1];
      if (!id) return errRes('Not Found', 404);

      const configs = await readConfigs(env);
      const idx = configs.findIndex((c) => c.id === id);
      if (idx === -1) return errRes('配置不存在', 404);
      const config = configs[idx];

      // 编辑配置：更新字段并重置触发状态，效果等同“改完从下一个匹配时间开始”（保留 id 与创建时间）
      if (plain && request.method === 'PUT') {
        const body = await request.json().catch(() => ({}));
        const v = validateInput(body);
        if (v.error) return errRes(v.error, 400);
        const tokens = await readTokens(env);
        if (v.value.tokenId && !tokens.some((t) => t.id === v.value.tokenId)) {
          return errRes('所选 GitHub Token 不存在', 400);
        }
        const dup = configs.some(
          (c) => c.id !== id && c.repo === v.value.repo && c.workflow === v.value.workflow && c.ref === v.value.ref
        );
        if (dup) return errRes('已存在相同「仓库 + 工作流 + 分支」的配置', 409);
        configs[idx] = {
          ...config,
          ...v.value,
          // 重置触发历史与调度锚点：编辑后不补触发旧时间
          lastRunSlot: undefined,
          lastRunAt: undefined,
          lastRunStatus: undefined,
          lastRunError: undefined,
          createdSlot: Math.floor(Date.now() / 60000),
        };
        await writeConfigs(env, configs);
        return json({ config: stripInternal(configs[idx]) });
      }

      // 删除配置
      if (plain && request.method === 'DELETE') {
        configs.splice(idx, 1);
        await writeConfigs(env, configs);
        return json({ ok: true });
      }

      // 立即触发
      if (action?.[2] === 'run' && request.method === 'POST') {
        if (!env.GITHUB_TOKEN) {
          return errRes('服务端未设置 GITHUB_TOKEN，请先运行 wrangler secret put GITHUB_TOKEN', 503);
        }
        const tokens = await readTokens(env);
        const resolved = resolveToken(env, tokens, config.tokenId);
        if (resolved.error) return errRes(resolved.error, 400);
        const r = await dispatchWorkflow(resolved.token, config.repo, config.workflow, config.ref);
        config.lastRunAt = new Date().toISOString();
        config.lastRunStatus = r.ok ? 'dispatched' : 'error';
        config.lastRunError = r.ok ? undefined : r.error;
        configs[idx] = config;
        await writeConfigs(env, configs);
        if (!r.ok) return errRes(`触发失败 (${r.status}): ${r.error}`, 502);
        return json({ ok: true, config: stripInternal(config) });
      }

      // 启用 / 暂停
      if (action?.[2] === 'toggle' && request.method === 'POST') {
        config.enabled = !config.enabled;
        configs[idx] = config;
        await writeConfigs(env, configs);
        return json({ config: stripInternal(config) });
      }

      return errRes('Not Found', 404);
    } catch (e) {
      return errRes('服务器内部错误: ' + (e?.message || String(e)), 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  },
};
