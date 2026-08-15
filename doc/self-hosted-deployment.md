# Cloud Mail 自托管部署

## 组成

- `cloud-mail-new`：Node/Hono 服务、Vue 前端、本地 SQLite、KV 和对象存储。
- `mail-relay-worker`：Cloudflare Email Routing 轻量转发 Worker。
- `cloudmail-token-broker`：保持独立，通过 Cloud Mail Public API 对接本服务。

## 阿里云 ACR 自动构建

在阿里云容器镜像服务中创建仓库 `cloud-mail-new`，代码源选择本 Git 仓库：

- 构建上下文：`/`
- Dockerfile：`/Dockerfile`
- 构建分支：部署时使用的分支
- 镜像版本：`latest`

也可以使用 `.github/workflows/docker-image.yml` 推送镜像，需要配置：

- Secret `ALIYUN_USERNAME`
- Secret `ALIYUN_PASSWORD`
- 可选 Variable `ALIYUN_REGISTRY`
- 可选 Variable `ALIYUN_NAMESPACE`

## 服务器部署

```bash
cp .env.example .env
# 修改 ADMIN_EMAIL、JWT_SECRET、MAIL_DOMAINS、INTERNAL_EMAIL_SECRET
docker compose pull
docker compose up -d
docker compose ps
curl http://127.0.0.1:8787/healthz
```

数据保存在 Docker 命名卷 `cloud-mail-new-data`：

- SQLite：`/data/cloud-mail.sqlite`
- 本地 KV：`/data/kv`
- 邮件附件和背景资源：`/data/objects`

## Email Routing Relay

进入 `mail-relay-worker`，配置：

```bash
npx wrangler secret put INTERNAL_EMAIL_SECRET
```

在 `wrangler.toml` 或 Cloudflare 控制台配置：

- `INTERNAL_EMAIL_INGEST_URL=https://你的域名/api/internal/email/ingest`
- `INTERNAL_EMAIL_MAX_BYTES=26214400`
- `INTERNAL_EMAIL_TIMEOUT_MS=20000`

部署：

```bash
pnpm install
pnpm deploy
```

然后把 Email Routing 规则指向该 Worker。

## Broker 对接

在 `cloudmail-token-broker` 管理端新增 Cloud Mail 实例：

- 同一 Docker 网络：`http://cloud-mail-new:8787`
- 跨服务器：`https://你的 Cloud Mail 域名`

Public API 保持：

- `/api/public/genToken`
- `/api/public/addUser`
- `/api/public/emailList`

## 回滚

1. 将 Email Routing 规则切回旧 Cloudflare Worker。
2. 将服务器 `.env` 中的 `IMAGE_NAME` 改回上一个镜像标签。
3. 执行 `docker compose pull && docker compose up -d`。
4. 数据卷保持不动，回滚镜像不会清除 SQLite、KV 或附件。
