# W-Mail

W-Mail 是部署在 Cloudflare Workers 上的邮件应用，提供个人邮箱、受限的机器人委托、项目业务邮箱、Web 邮件界面及 MCP 接口。目录和邮箱元数据使用 SQLite Durable Objects，原始邮件和附件使用私有 R2，投递事件由 Queues 消费。身份验证依赖兼容的 W-ID 服务。

## 本地开发

使用 Node.js 24，在仓库根目录执行：

```sh
npm ci
npm run typecheck
npm run build
npm run dev
```

开发入口为 `http://localhost:8787`。可通过 `/api/health` 查看绑定状态，通过 `/openapi.json` 查看 HTTP 接口描述。示例域名使用保留的 `.invalid` 后缀。登录和账户校验需要自有 W-ID 配置，开发密钥写入 Git 忽略的 `.dev.vars.local`。本地开发使用模拟邮件路由；打开页面不需要配置真实收件地址。

## 发布

GitHub Actions 在 PR 和 main 推送时扫描凭据、检查类型、构建 Worker 并验证发行包。发布与 `package.json` 一致的 `vX.Y.Z` 标签后，工作流会从 main 历史中的对应提交生成 GitHub Release，附带 Worker 压缩包、逐文件清单和 SHA256SUMS。

安装发布包时，将三个附件下载到同一目录，执行 `sha256sum -c SHA256SUMS`，解压后进入 `w-mail/`，执行 `npm ci`。压缩包中的 `dist/index.js` 是已经构建的 Worker。项目和依赖许可随包提供，详见 [第三方声明](THIRD_PARTY_NOTICES.md)。

## 自托管部署

发布工作流不激活邮件服务。部署前先在自己的 Cloudflare 账户准备模板中列出的 SQLite Durable Objects、R2 桶、事件队列、邮件发送及路由绑定，并配置域名和 W-ID。提供可部署 Workers 及所需绑定的 Cloudflare 凭据；仅有 Pages 编辑权限的令牌无法部署此应用。

将运行配置写入权限为 `0600` 的本地文件，格式为每行 `KEY=value`。必填项包括：

- `APP_ORIGIN`、`W_ID_SSO_URL` 为自有 HTTPS origin，`MAIL_DOMAIN` 必须包含在逗号分隔的 `MAIL_DOMAINS` 中。
- `SESSION_KEY`、`ORIGIN_KEY` 使用分别生成的 32 字节 Base64URL 无填充密钥。已部署实例需沿用其有效密钥。
- `W_ID_ACCOUNT_KEY`、`ROUTING_ZONE_ID`、`ROUTING_API_TOKEN` 来自自有账户。邮箱路由的运行时令牌须限定在目标区域。
- `FLEET_PROJECT_IDS` 是准许集中读取的项目 ID 数组，空集合填写 `[]`。发信开关 `SENDING_ENABLED` 默认关闭，遥测 `W_RADAR_ENABLED` 默认关闭。

在解压目录中运行 `W_MAIL_RUNTIME_ENV_FILE=/path/to/runtime.env npm run deploy`。此命令会校验清单、写入 Worker secrets 并上传已构建的 Worker，目标 Worker 名称为 `w-mail`，部署沿用已配置的邮件路由；首次搭建时需由区域管理员将主域名的 `inbox@MAIL_DOMAIN` 路由到该 Worker。需要保护好目标账户的身份密钥、已有邮箱资源和 DNS 配置。

GitHub 上也可以在 main 手动运行 **Deploy released Worker** 并填写已发布的版本标签。该工作流校验归属、版本、提交与摘要后部署原包。在 GitHub 的 `production` 环境设置变量 `CLOUDFLARE_ACCOUNT_ID`，以及密钥 `W_MAIL_WORKERS_DEPLOY_TOKEN`（部署专用）和 `W_MAIL_RUNTIME_ENV`（上述运行配置全文）。令牌和邮件账户运行密钥应分别配置。
