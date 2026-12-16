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
export async function listWorkflows(token, repo) {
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
export async function dispatchWorkflow(token, repo, workflowFile, ref) {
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
