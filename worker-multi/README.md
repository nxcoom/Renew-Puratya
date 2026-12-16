# GitHub Actions 定时触发器（Cloudflare Worker）

通过 Cloudflare Cron（每 5 分钟检查一次）按 cron 表达式调用 GitHub `workflow_dispatch` API，弥补 GitHub 原生 schedule 定时器的延迟与漂移。所有 cron 均以 **UTC** 计算，与 GitHub 一致。

> 本仓库源码由线上 `gh-actions-trigger` Worker 的单文件 bundle 反向还原而成，结构按 bundle 内的源文件注释重建，功能与线上一致（已包含登录页 `[hidden]` 修复）。

## 目录结构

```
src/
  cron.js      5 字段 cron 解析器（UTC，支持 * , - /）
  github.js    GitHub REST API 封装（列 workflows / 触发 workflow_dispatch）
  index.js     Worker 入口：fetch 路由 + scheduled 调度
public/
  index.html   管理界面（内嵌到 Worker 中）
scripts/
  build-dashboard-bundle.mjs  生成单文件 dist/worker.js
wrangler.toml
package.json
```

## 构建

```bash
npm install          # 只为安装 wrangler，构建本身无依赖
npm run build:dashboard
```

生成 `dist/worker.js`，这是一个不含 import 的单文件 ES Module。

## 部署

### 方式 A：wrangler

1. 创建 KV namespace 并填入 `wrangler.toml`：

   ```bash
   wrangler kv namespace create CONFIG_KV
   # 把输出的 id 填到 wrangler.toml 的 [[kv_namespaces]]
   ```

2. 设置密码和 GitHub token（建议用 secret，而不是明文变量）：

   ```bash
   wrangler secret put ACCESS_PASSWORD
   wrangler secret put GITHUB_TOKEN
   ```

   `GITHUB_TOKEN` 需要目标仓库的 Actions 写权限（fine-grained token 勾选 Actions: Read and write，或 classic token 的 `repo` / `workflow` 权限）。

3. 部署：

   ```bash
   npm run deploy
   ```

   `[build]` 会自动先执行 `node scripts/build-dashboard-bundle.mjs`。定时器由 `wrangler.toml` 的 `[triggers] crons = ["*/5 * * * *"]` 创建。

### 方式 B：Cloudflare Dashboard 在线编辑器

1. `npm run build:dashboard`
2. 打开 Worker → Edit code，删除原内容，粘贴 `dist/worker.js` 全文 → Deploy。
3. 在 Settings → Variables 里配置 `ACCESS_PASSWORD`、`GITHUB_TOKEN`，并确认 `CONFIG_KV` 绑定存在。
4. 在 Triggers 里添加 Cron `*/5 * * * *`。

## 使用

打开 Worker 域名，输入 `ACCESS_PASSWORD` 登录，即可：

- 添加工作流：填 `owner/repo`（也支持粘贴 GitHub URL），拉取 workflow 列表或手动填文件名，选分支，设置 cron 或简单间隔；
- 立即运行 / 编辑 / 暂停 / 删除；
- 查看下次运行时间与最近触发状态。

## API

除 `GET /` 外都需要请求头 `X-Access-Token: <ACCESS_PASSWORD>`（或 `Authorization: Bearer ...`）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/configs` | 配置列表（含 nextRunAt） |
| POST | `/api/configs` | 新建配置 |
| PUT | `/api/configs/:id` | 编辑配置 |
| DELETE | `/api/configs/:id` | 删除配置 |
| POST | `/api/configs/:id/run` | 立即触发 |
| POST | `/api/configs/:id/toggle` | 启用/暂停 |
| GET | `/api/workflows?repo=owner/repo` | 列出仓库工作流 |

## 说明

- 配置保存在 KV 的 `configs` 键中。
- cron 模式下，添加/编辑后从**下一个**匹配时间开始，不补触发；调度器每 5 分钟运行一次，会补触发最近一个未执行过的匹配槽（停机后最多补一次）。
- interval 模式按上次触发时间（或创建时间）计算，最小 5 分钟。
