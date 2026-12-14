/**
 * Cloudflare Worker 定时触发 GitHub Actions 续期
 *
 * 说明: Puratya 续期接口强制 Turnstile 校验, Worker 无法直接完成续期;
 * Worker 只负责每天定时 dispatch GitHub Actions (脚本在 Actions 的浏览器环境里跑)。
 *
 * 部署:
 *   wrangler deploy
 *   wrangler secret put GITHUB_TOKEN   # GitHub token, 权限: repo + workflow
 *
 * 手动测试: 浏览器/curl 访问 Worker 的 workers.dev 地址即可触发一次 dispatch
 */

const REPO = "nxcoom/Renew-Puratya";
const BRANCHES = ["main"]; // 多账号时改成 ["acc1", "acc2", ...]

async function dispatch(token, ref) {
  const res = await fetch(
    `https://api.github.com/repos/${REPO}/actions/workflows/renew.yml/dispatches`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "renew-pur-worker",
      },
      body: JSON.stringify({ ref }),
    }
  );
  return { ref, status: res.status, ok: res.ok };
}

export default {
  async scheduled(event, env, ctx) {
    const token = env.GITHUB_TOKEN; // Worker 的 Secret 中存放的触发 token
    for (const ref of BRANCHES) {
      const r = await dispatch(token, ref);
      console.log(r.ref, r.status); // 成功返回 204
    }
  },

  // 手动测试: GET / 触发一次 dispatch
  async fetch(request, env, ctx) {
    const token = env.GITHUB_TOKEN;
    if (!token) {
      return new Response("GITHUB_TOKEN secret is not set", { status: 500 });
    }
    const results = [];
    for (const ref of BRANCHES) {
      results.push(await dispatch(token, ref));
    }
    return Response.json({ ok: results.every((r) => r.ok), results });
  },
};
