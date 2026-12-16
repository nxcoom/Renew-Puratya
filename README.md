## 🚀 Puratya (MWS) 自动续期（GitHub Actions）

用于定时自动续期 [cloud.puratya.com/dash](https://cloud.puratya.com/dash)（已迁移至 `cloud.m-ws.cc`，两域名后端通用）的免费 Bot / Site。

> ⚠️ **为什么不能直接跑在 Cloudflare Worker 里？**
> 续期接口 `POST /api/bots/<id>/renew` 服务端强制校验 Cloudflare Turnstile（无 token 返回 `403 {"code":"captcha_required"}`），Turnstile 挑战必须在真实浏览器中执行，Worker 里无法生成有效 token。因此本方案与 `Renew-Bothosting` 一样，用 **SeleniumBase（undetected Chrome）在 GitHub Actions 里跑**，Cloudflare Worker 只负责定时触发 Actions。

━━━━━━━━━━━━━━━━━━━━━━

### 🔐 登录方式与 Secrets 配置

站点登录是 **Discord OAuth**，没有账号密码登录。脚本用浏览器 Cookie `__Host-mrtcloud_token`（JWT，有效期约 30 天）鉴权；每次运行会自动走 `/api/auth/handoff` 换发新 token（同样是 30 天有效期），并通过 `GH_PAT` 回写 Secret，实现登录态永不过期。

获取 TOKEN：浏览器登录 `cloud.puratya.com` → F12 → Application → Cookies → 复制 `__Host-mrtcloud_token` 的值。

| Secret 名称 | 是否必填 | 说明 |
|---|---|---|
| TOKEN | ✅ 必填 | `__Host-mrtcloud_token` 的值（JWT） |
| GH_PAT | ❌ 推荐 | classic PAT，`repo` 权限；用于回写刷新后的 TOKEN，不配则 30 天后需手动更新 |
| EMAIL | ❌ 可选 | 仅用于通知里显示登录账户（打码） |
| NODE_LINK | ❌ 可选 | 代理链接（vless:// vmess:// trojan:// hysteria2:// socks5:// 等），走 `setup_proxy.sh` 的 sing-box |
| TG_BOT_TOKEN | ❌ 可选 | Telegram Bot Token（用于发送通知） |
| TG_CHAT_ID | ❌ 可选 | Telegram Chat ID |

> 可选变量：`RENEW_THRESHOLD_HOURS` — 剩余小时数低于该值才续期。当前仓库 Variables 设为 **168**（即在剩余 7 天时就续期），每 7 天可续一次、续后重置为 167h。
> 历史：默认 24h 时，Bot 剩 120h 被判定为“未到续期时间”连续跳过多次，故调到 168h。

### 🧩 多账号方案（5 个分支 + Cloudflare Worker 定时触发）

与 `Renew-Bothosting` 相同：每个账号对应一个分支（`acc1` ~ `acc5`），脚本按分支名读取带前缀的 Secret（`ACC1_TOKEN`、`ACC1_EMAIL`、`ACC1_NODE_LINK` ...）；`main` 分支回退读取不带前缀的 `TOKEN` / `EMAIL` / `NODE_LINK`。TG 通知所有账号共用。

### 部署步骤

1. fork 本项目，在 Actions 菜单允许工作流
2. 在 `Settings → Secrets and variables → Actions` 添加 `TOKEN`（必填）、`GH_PAT`（推荐）、`EMAIL` / `TG_*`（可选）
3. 去 Actions 菜单手动运行一次工作流，确认日志里出现 `✅ 登录成功` 和续期/跳过结果
4. 按需配置 Cloudflare Worker 定时触发（见 `worker/index.js` + `wrangler.jsonc`）

### 已部署实例（nxcoom）

| 项目 | 值 |
|---|---|
| GitHub 仓库 | https://github.com/nxcoom/Renew-Puratya （Public） |
| Actions 触发 | `schedule` 每天 UTC 03:00 + `workflow_dispatch`（Worker 定时 dispatch） |
| Cloudflare Worker | https://renew-pur.vvvc.workers.dev （cron `0 3 * * *`，Worker Secret `GITHUB_TOKEN`） |
| Secrets | `TOKEN`、`GH_PAT`（自动回写刷新后的 TOKEN） |
| 手动触发测试 | `curl https://renew-pur.vvvc.workers.dev/` → 返回 `{"ok":true,...}` 并 dispatch 一次 Actions |
| 多账号触发器 | https://gh-actions-trigger.2ss.workers.dev/ （密码 `8019081926`，支持多 GitHub Token，见 `worker-multi/`） |

### 🔑 多账号触发器（worker-multi）

原来的 `renew-pur` Worker 只能存一个 GitHub Token；`gh-actions-trigger` 支持**每个 GitHub 账号一个 Token**，因为 `nxcoom/Renew-Puratya` 与 `nslooks/Renew-Bothosting` 属于不同账号，单一 Token 无法同时触发。

用法：
1. 打开 https://gh-actions-trigger.2ss.workers.dev/ → 输入密码 → 「🔑 账号管理」添加各 GitHub 账号的 Token（列表只显示脱敏前缀后缀）
2. 「＋ 添加工作流」→ 仓库 `nxcoom/Renew-Puratya`、工作流 `renew.yml`、ref `main`、选对应 GitHub 账号、设间隔（当前 720 分钟）→ 添加
3. 点「▶ 立即运行」可马上触发一次

源码与部署配置在 `worker-multi/`：`src/index.js` 增加 `/api/tokens` 接口与 `resolveToken()`，每条配置记录 `tokenId`，调度/手动触发时按 `tokenId` 选对应 Token；前端加「账号管理」弹窗与表单账号下拉。`wrangler.toml` 指向 CF 账号 `935a5388…` 的 KV `0541ea6d…`。重新部署：`cd worker-multi && npm run deploy`，注意 wrangler 部署会清掉 secrets，部署后需重新 `wrangler secret put ACCESS_PASSWORD` / `GITHUB_TOKEN`。

Worker 源码修改后重新部署：

```bash
cd Renew-Puratya && wrangler deploy
```

### 续期判定逻辑

1. 打开站点并注入 Cookie；先走 `/api/auth/handoff` 换发新 token（30 天有效期）
2. `GET /api/auth/me` → 拿 `turnstile_site_key`、用户名、套餐
3. `GET /api/bots` + `GET /api/sites` → 遍历 `bots[]`、`shared_bots[]`、`sites[]`（含共享实例），读 `timer.remaining_hours`
4. 剩余时间 < 阈值（默认 24h）时：
   - 离线实例先 `POST /api/bots/<id>/start` 唤醒（必要时带 Turnstile token），等待 8 秒
   - 页面内渲染 Turnstile（`action=renew`）拿 token → `POST /api/bots/<id>/renew`（或 `/api/sites/<id>/renew`）body `{"turnstile_token": "..."}`
5. **二次核验**：重新拉取列表对比续期前后剩余时间（增加或 >= 167h 才算成功；Site 前后都是 0h 视为 `skipped` 不计失败）
6. 刷新页面截图归档（Actions artifact）+ Telegram 图文报告（可选）；有失败时 `exit 1` 让 Actions 标红

### 参考实现吸收点

对比 [zdsamsn-sa/MWS-puratya-renew](https://github.com/zdsamsn-sa/MWS-puratya-renew) 后吸收的改进：

- 用 `/api/bots` + `/api/sites` 独立接口替代 `/api/dashboard`（覆盖 `shared_bots` / `shared_sites`）
- 离线实例续期前 `start` 唤醒
- 续期后二次核验（时间对比），Site 0h 不可续期自动 `skipped`
- 截图归档 + TG `sendPhoto` 图文报告
- workflow：`libasound2t64` 等 Ubuntu 24.04 包名修复、`TZ: Asia/Shanghai`、`timeout-minutes: 30`、artifact 上传
- 有失败时 `exit 1`（让 Actions 状态如实反映）

未采纳：Patchright/Playwright 重写、Deflare/Peak 外部打码、UI 点击兜底 —— SeleniumBase + Turnstile 本地已实测稳定自动通过，无需额外依赖/付费服务；如遇 Turnstile 风控可再加代理。

### 注意事项

- 站点每 7 天可续期一次，每次续期重置为 167h；阈值默认 24h，即到期前 1 天内才续
- Turnstile 在 undetected Chrome 里一般自动通过；若遇到需要交互，脚本会自动尝试点击验证框
- 站点正在从 `cloud.puratya.com` 迁移到 `cloud.m-ws.cc`，脚本默认用新域名，可用环境变量 `BASE_URL` 覆盖
- `NODE_LINK` 支持的代理协议：vmess / vless / hysteria2 / tuic / anytls / socks5 等（同 Renew-Bothosting）
- 自动续期不代表可以无底线薅羊毛，不建议多账号

### 本地运行

```bash
pip install seleniumbase requests && seleniumbase install chromedriver
TOKEN="eyJ..." xvfb-run --auto-servernum python3 app.py
```

## ⚠️ 免责声明

本程序仅供学习了解，非盈利目的，如转载须注明来源。
使用本程序必循遵守部署服务器所在地、所在国家和用户所在国家的法律法规，程序作者不对使用者任何不当行为负责。
