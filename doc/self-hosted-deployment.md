# Cloud Mail 自托管部署手册

本文按你的实际环境写：

- 主站：`cloudnewmail.xiaoasi.xyz`
- 宿主机数据目录：`/www/docker/cloud-mail-new/data`
- Relay Worker：`cloudmail-email-relay`
- Cloudflare 只保留 Email Routing + Relay Worker
- 旧 Worker / D1 / KV / R2 已废弃

---

## 1. 架构

```text
Cloudflare Email Routing
→ cloudmail-email-relay
→ https://cloudnewmail.xiaoasi.xyz/api/internal/email/ingest
→ 服务器上的 cloud-mail-new
→ SQLite + 本地 KV + 本地对象存储
```

### 目录

- 项目仓库：`C:\Users\xiaoasi\Desktop\email\cloud-mail-new`
- 服务端配置：`C:\Users\xiaoasi\Desktop\email\cloud-mail-new\.env`
- Docker Compose：`C:\Users\xiaoasi\Desktop\email\cloud-mail-new\docker-compose.yml`
- Relay Worker：`C:\Users\xiaoasi\Desktop\email\cloud-mail-new\mail-relay-worker`

---

## 2. 服务器准备

### 2.1 建目录

```bash
mkdir -p /www/docker/cloud-mail-new/data
```

建议最终形成：

```text
/www/docker/cloud-mail-new/
  ├─ .env
  ├─ docker-compose.yml
  └─ data/
```

### 2.2 写 `.env`

从本仓库的 `server.env.example` 复制，再改这些项：

- `IMAGE_NAME`
- `DATA_DIR_HOST=/www/docker/cloud-mail-new/data`
- `HTTP_PORT`（如果 8787 占用就换成别的）
- `ADMIN_EMAIL`
- `JWT_SECRET`
- `MAIL_DOMAINS`
- `INTERNAL_EMAIL_SECRET`

示例：

```env
IMAGE_NAME=registry.cn-hangzhou.aliyuncs.com/jiangshitong/cloud-mail-new:latest
DATA_DIR_HOST=/www/docker/cloud-mail-new/data
HTTP_PORT=17887

ADMIN_EMAIL=admin@xiaoasi.icu
JWT_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
MAIL_DOMAINS=["xiaoasi.icu","arcticbrook.com","dawncourt.com","huxleygate.com","wiltonroute.com","huxleyrelay.com","bristolrelay.com","cliftonroute.com"]

INTERNAL_EMAIL_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
INTERNAL_EMAIL_MAX_BYTES=26214400
INTERNAL_EMAIL_MAX_SKEW_SECONDS=300

DATA_DIR=/data
DB_PATH=/data/cloud-mail.sqlite
KV_DIR=/data/kv
OBJECT_DIR=/data/objects
AUTO_INIT_DATABASE=true

HOST=0.0.0.0
PORT=8787
DAILY_JOB_HOUR=0
ORM_LOG=false
ANALYSIS_CACHE=false
PROJECT_LINK=true
```

### 2.3 启动容器

```bash
docker compose pull
docker compose up -d
docker compose ps
```

### 2.4 检查健康

```bash
curl http://127.0.0.1:17887/healthz
```

正常应返回：

```json
{"ok":true,"runtime":"node","database":"sqlite"}
```

---

## 3. 首次初始化

浏览器打开：

```text
https://cloudnewmail.xiaoasi.xyz/api/init/<JWT_SECRET>
```

返回 `success` 就完成数据库初始化。

如果要命令行：

```bash
curl https://cloudnewmail.xiaoasi.xyz/api/init/<JWT_SECRET>
```

---

## 4. 主站登录

### 4.1 管理员账号

你当前配置里：

- `ADMIN_EMAIL=admin@xiaoasi.icu`

首次登录后，前端会按原系统逻辑使用这个邮箱作为管理员。

### 4.2 访问地址

- 收件箱：`https://cloudnewmail.xiaoasi.xyz/inbox`
- 邮件详情：`https://cloudnewmail.xiaoasi.xyz/message`

---

## 5. Cloudflare Relay Worker

Relay Worker 的作用只有一个：

> 接收 Cloudflare Email Routing 转来的原始邮件，再签名转发到你自己的主站。

它不需要 D1 / KV / R2。

### 5.1 新建 Worker（首次创建时）

Cloudflare Dashboard：

1. `Workers & Pages`
2. `Create application`
3. `Create Worker`
4. 名字填：`cloudmail-email-relay`
5. 先用默认模板创建也行

### 5.2 你当前已经手动部署的 Worker

如果 Cloudflare 里的 Worker 已经粘贴过 Relay 代码并且已经成功收信，**这里不需要再次粘贴代码，也不需要重新点击 Deploy**。

你当前网页创建的 Worker 名称是：

```text
falling-recipe-c436
```

后续只做日志设置时，直接进入这个 Worker 的设置页面操作即可。邮件路由、两个变量和现有代码都保持不动。

### 5.3 首次创建时替换代码

把 Worker 里的默认 `worker.js` 全部替换成：

`C:\Users\xiaoasi\Desktop\email\cloud-mail-new\mail-relay-worker\src\index.js`

首次创建 Worker 时才需要点击 `Deploy`。

### 5.4 配变量

进入：

`Workers & Pages → falling-recipe-c436 → Settings → Variables and secrets`

只保留这两个：

- `INTERNAL_EMAIL_INGEST_URL`
- `INTERNAL_EMAIL_SECRET`

建议值：

```text
INTERNAL_EMAIL_INGEST_URL=https://cloudnewmail.xiaoasi.xyz/api/internal/email/ingest
```

`INTERNAL_EMAIL_SECRET` 必须和服务器 `.env` 里的同名值一致。

### 5.5 关闭 Observability / Workers Logs

这一步与 Worker 代码无关，不需要重新粘贴 `index.js`。

本地配置已经处理完成。当前文件：

`C:\Users\xiaoasi\Desktop\email\cloud-mail-new\mail-relay-worker\wrangler.toml`

里面已经明确写成：

```toml
[observability]
enabled = false
```

这样以后从本地部署时也会继续保持关闭。

你当前 Worker 是网页手动创建的，所以本地 `wrangler.toml` 的变化不会自动同步到 Cloudflare。要关闭网页端设置：

1. 打开 `Workers & Pages`。
2. 点击 `falling-recipe-c436`。
3. 打开 `Observability`。
4. 将 `Workers Logs` / `Invocation logs` 关闭（页面显示哪个开关就关闭哪个）。
5. 如果页面有 `Traces`，也保持关闭。
6. 点击 `Save` 或 `Apply`（如果页面没有按钮，切换开关后等待状态保存）。

Cloudflare 文档中的日志查看入口是 `Workers & Pages → Worker → Observability`；Paid 计划包含每月 20 million 个日志事件，超出后按额外事件计费，因此你的目标是保持该 Worker 的日志采集开关关闭。citeturn1view0

### 5.6 如果以后要从本地 CLI 更新这个网页创建的 Worker

网页创建的 Worker 也可以由 Wrangler 接管，但必须先让本地配置中的 Worker 名称与 Cloudflare 中的实际名称一致。当前本地配置写的是：

```toml
name = "cloudmail-email-relay"
```

而 Cloudflare 中实际名称是：

```text
falling-recipe-c436
```

如果以后要用本地 CLI 更新现有 Worker，把 `wrangler.toml` 的 `name` 改成 `falling-recipe-c436`，再执行：

```powershell
cd C:\Users\xiaoasi\Desktop\email\cloud-mail-new\mail-relay-worker
npx wrangler login
npx wrangler deploy
```

Wrangler 会根据配置文件的 `name` 部署到对应 Worker；Cloudflare 也提供 `wrangler init --from-dash <WORKER_NAME>` 用于从网页创建的 Worker 初始化本地项目。citeturn1view1

在你当前“只关闭日志、不改代码”的场景，不执行上面的 CLI 部署步骤。

---

## 6. Email Routing

去 Cloudflare：

`Email Service → Email Routing`

对每个域名都做一次：

1. `Onboard domain`
2. `Routing rules`
3. `Create routing rule`
4. 目标选 `Send to a Worker`
5. Worker 选 `cloudmail-email-relay`

你当前域名列表：

- `xiaoasi.icu`
- `arcticbrook.com`
- `dawncourt.com`
- `huxleygate.com`
- `wiltonroute.com`
- `huxleyrelay.com`
- `bristolrelay.com`
- `cliftonroute.com`

### 测试方式

给任意地址发邮件，例如：

```text
test1234@xiaoasi.icu
```

如果路由成功，主站收件箱里能看到。

---

## 7. Broker 对接

`cloudmail-token-broker` 保持独立，不需要合并进来。

它对接主站时，直接用：

```text
https://cloudnewmail.xiaoasi.xyz
```

如果和主站同机同网，也可以用内网地址。

### 保持的 Public API

- `/api/public/genToken`
- `/api/public/addUser`
- `/api/public/emailList`

---

## 8. 费用控制

你现在已经做对了这些事：

- 删除旧 Worker
- 删除旧 D1
- 删除旧 KV
- 只保留 Relay Worker

为了尽量不产生额外费用：

1. Relay Worker 的 `Logs` 关闭
2. `Traces` 关闭
3. 不开 `Exports`
4. 不开额外 Observability 配置

注意：如果你本身是 **Workers Paid** 计划，仍会有最低月费。

---

## 9. 回滚

如果要回退：

1. 先把 Cloudflare Email Routing 规则切掉
2. 让 Relay Worker 停用
3. 服务器 `.env` 的 `IMAGE_NAME` 改回旧镜像
4. `docker compose pull && docker compose up -d`

数据不会因为换镜像被清空，仍在：

- `/www/docker/cloud-mail-new/data/cloud-mail.sqlite`
- `/www/docker/cloud-mail-new/data/kv`
- `/www/docker/cloud-mail-new/data/objects`

---

## 10. 常见问题

### 10.1 `healthz` 正常，但收不到邮件

检查顺序：

1. `INTERNAL_EMAIL_SECRET` 两边是否一致
2. `INTERNAL_EMAIL_INGEST_URL` 是否正确
3. Email Routing 是否真正指向 `cloudmail-email-relay`
4. 域名 MX 是否走 Cloudflare Email Routing

### 10.2 Worker 页面显示 `No fetch handler!`

这是正常的。
这个 Worker 只做邮件处理，不负责网页访问。

### 10.3 端口冲突

改 `.env` 里的：

```env
HTTP_PORT=17887
```

然后用：

```bash
docker compose up -d
```

### 10.4 想看日志

去 Cloudflare Worker 的 `Observability` 页面。
如果不想产生额外日志计费，保持 `Workers Logs` 和 `Traces` 关闭。

### 10.5 验证 Workers Logs 和 Traces 已关闭

#### 方法一：网页确认

进入：

```text
Workers & Pages → falling-recipe-c436 → Observability
```

确认：

- `Logs` 开关为灰色关闭状态；
- `Traces` 开关为灰色关闭状态；
- 刷新页面后仍然保持灰色。

橙色的 `Update your Wrangler config to ensure settings are consistent across deployments`
是配置一致性提示，不是邮件转发故障。当前本地配置已写成：

```toml
[observability]
enabled = false
```

#### 方法二：发一封测试邮件

1. 先记下当前时间，例如 `2026-08-15 20:00`。
2. 发一封测试邮件到任意已配置域名的收件地址。
3. 确认主站能收到邮件。
4. 回到 Worker 的 `Observability → Logs`，时间范围只选择测试邮件之后。
5. 没有新增该 Worker 的 invocation log，且 `Traces` 没有新增记录，即可确认没有新日志/追踪数据。

主站能正常收信与 Workers Logs 无关；Observability 关闭后，邮件转发仍应继续工作。

#### 方法三：使用 Cloudflare API 精确查看

如果你已经有 Cloudflare API Token，可以在 PowerShell 中执行：

```powershell
$accountId = "替换为你的 Cloudflare Account ID"
$workerName = "falling-recipe-c436"
$token = "替换为你的 API Token"

$headers = @{
  Authorization = "Bearer $token"
}

$result = Invoke-RestMethod `
  -Method Get `
  -Uri "https://api.cloudflare.com/client/v4/accounts/$accountId/workers/scripts/$workerName/script-settings" `
  -Headers $headers

$result.result.observability
```

结果中重点确认：

```text
enabled = false
logs.enabled = false
logs.invocation_logs = false
traces.enabled = false
```

不要把 API Token 写进 Git 或发到聊天中。Cloudflare 的脚本设置接口提供了
`observability.enabled`、`logs.enabled`、`logs.invocation_logs` 和
`traces.enabled` 这些状态字段，可用于精确核验。

---

## 11. 你现在的最短上线顺序

1. 服务器 `.env` 配好
2. `docker compose up -d`
3. `curl http://127.0.0.1:17887/healthz`
4. 浏览器打开 `/api/init/<JWT_SECRET>`
5. Cloudflare 新建 Relay Worker（首次部署才需要）
6. 配 `INTERNAL_EMAIL_INGEST_URL`
7. 配 `INTERNAL_EMAIL_SECRET`
8. Email Routing 指向当前 Relay Worker
9. 关闭 `Observability / Workers Logs / Traces`
10. 发测试邮件
