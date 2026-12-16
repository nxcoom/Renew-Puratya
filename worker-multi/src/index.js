// Cloudflare Worker 入口：
// - fetch：托管前端页面 + /api/* 接口（前端页面来自 public/index.html，构建时内联）
// - scheduled：按 wrangler.toml 的 crons 定期运行，比对每个配置的 cron 表达式，
//   到期则调用 GitHub workflow_dispatch API 触发工作流。

import { parseCron, prevMatchTs, nextMatchTs } from './cron.js';
import { listWorkflows, dispatchWorkflow } from './github.js';
import PAGE_HTML from '../public/index.html';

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
