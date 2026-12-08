# Cloudflare Worker 使用说明

本文档介绍如何部署并使用仓库中的 Cloudflare Worker，用于生成和轮换 token、更新管理员邮箱/发件人邮箱，并将 JSON 数据上传/下载到同一个 KV 命名空间中。当前实现采用可重用 token 语义：token 生成后在轮换周期内可重复使用，执行上传、修改邮箱等操作都不会使其失效；只有手动轮换或到达轮换周期自动轮换后，旧 token 才会失效。

## 1. 部署前准备

### 1.1 依赖

- Node.js
- Wrangler CLI
- 一个 Cloudflare 账户

### 1.2 安装依赖

在 [server](../server) 目录下执行：

```bash
cd server
npm install
```

## 2. 配置 KV

当前 Worker 使用同一个 KV 命名空间 `DESC_DATA` 存储以下内容：

- `admin_email`：管理员邮箱
- `resend_api_key`：Resend 平台 API Key
- `resend_from`：Resend 发件人地址
- `token_hash`：当前有效 token 的 SHA-256 哈希
- `token_replace_time`：当前 token 的生成/更新时间
- `token_rotate_days`：自动轮换 token 的间隔天数（建议至少 30）
- `admin_email_change_code`：待验证的管理员邮箱变更验证码的 **SHA-256 哈希**（明文只出现在邮件里；验证码为 8 位数字，变更成功后自动清除）
- `admin_email_change_code_time`：验证码生成时间，用于过期判断和发送频控
- `admin_code_fail:{token 指纹}`：验证码错误计数（10 分钟窗口，错 5 次锁定；成功后自动清除）
- `token_initialized`：首次成功生成 token 后写入的标志位。存在该键时，即使 `token_hash` 丢失（被误删、迁移不完整）也不会再允许无鉴权生成新 token —— 需维护者确认后手动清除该键才能重新初始化
- `cors_origin`：可选，CORS 允许的来源，默认 `*`（如需限定可设为如 `https://panel.example.com`）
- `data:{type}:{type}_map`：上传的 JSON 数据，键名格式示例：`data:item:item_map`
- `data:{type}:{type}_map:version:{时间戳}-{随机串}`：上传时自动保留的历史快照，每种类型最多 5 份，可用于回滚
- `alert_last:{事件}`：高信号告警冷却标记（1 小时），避免 5xx / `token_hash` 丢失时重复发信
- `ratelimit:*`：未绑定 Durable Object 时的 KV 兜底限流计数；生产环境由 `RATE_LIMITER` Durable Object 原子计数

### 2.1 创建 KV 命名空间

在 Cloudflare Dashboard 中创建一个 KV 命名空间，然后将其 ID 写入 [server/wrangler.jsonc](../server/wrangler.jsonc) 的 `kv_namespaces` 配置中。

### 2.2 写入初始配置

本地或部署后可使用 Wrangler 写入 KV：

```bash
cd server
npx wrangler kv key put "admin_email" "your@mail.com" --binding=DESC_DATA --remote
# 历史写法；推荐改用 2.3 的 RESEND_API_KEY secret
npx wrangler kv key put "resend_api_key" "re_xxx" --binding=DESC_DATA --remote
npx wrangler kv key put "resend_from" "no-reply@yourdomain.com" --binding=DESC_DATA --remote
npx wrangler kv key put "token_rotate_days" "30" --binding=DESC_DATA --remote
```

### 2.3 配置 Worker secrets

以下三项用 Worker secret 注入，不要写进 `wrangler.jsonc`：

```bash
cd server
# Resend API Key（迁移完成后可删除 KV 中的 resend_api_key 旧值）
npx wrangler secret put RESEND_API_KEY
# 首次初始化引导密钥；同时是管理脚本跳过 Turnstile 的 header 值
npx wrangler secret put INIT_BOOTSTRAP_SECRET
# Turnstile secret key（无 token 的 generate-reset-hash 调用会强制校验）
npx wrangler secret put TURNSTILE_SECRET_KEY
```

当前已创建的 widget：sitekey `0x4AAAAAAGljCnUEwAEZaz-Q`，域名 `desc.cmyk.dpdns.org`，模式 `invisible`。客户端把 widget 返回的 token 放进 `cf_turnstile_response` 即可。

`INIT_BOOTSTRAP_SECRET` 只在「KV 从未初始化」或管理员用脚本调用时需要，通过请求头 `X-Init-Bootstrap-Secret` 传递；请自行生成一个高强度随机串并妥善保存。

## 3. 部署 Worker

配置里已设置 `workers_dev: false`，Worker **不再有 `*.workers.dev` 默认域名**，必须绑定自定义域对外服务。原因是 WAF 限速规则只能挂在自己的 zone 上，且只在控制台关闭 workers.dev 会被下次 `wrangler deploy` 恢复。

在 [server](../server) 目录下执行：

```bash
npx wrangler deploy
```

部署成功后，在 Cloudflare Dashboard → Workers & Pages → 该 Worker → Settings → Domains & Routes 绑定自定义域。下文的接口示例统一用 `https://api.example.com` 表示该域名。

## 4. API 接口说明

下面的接口均基于 Worker 的根地址。

### 4.0 通用约定

- 除下载接口外，成功时返回 HTTP `200`，响应体为 `{"success": true, "message": "..."}`
- 失败时返回对应的 4xx/5xx 状态码，响应体为 `{"error": "错误描述"}`
- 写接口按客户端滑动窗口限流：优先按客户端 IP（`CF-Connecting-IP`，回退 `x-forwarded-for`），IP 不可用时退化为按 token 指纹。生产环境用 `RATE_LIMITER` Durable Object 做原子计数，不会被跨 POP 并发击穿；未绑定时回退 KV 尽力而为。邮箱变更类接口每 60 秒最多 5 次，上传接口每 60 秒最多 60 次，回滚接口每 60 秒最多 5 次，超出返回 `429`
- 发邮件接口额外收紧：`generate-reset-hash` 每 10 分钟最多 3 次 / IP，`send-admin-email-change-code` 每 60 秒最多 3 次 / IP。全局冷却是「谁先到谁占用」，单靠它挡不住多 IP 轮换占用冷却和耗尽邮件额度；这里先按 IP 限流，再检查全局冷却
- **首次初始化**：`generate-reset-hash` 仅在 KV 从未初始化过时允许无 token 调用，且必须带请求头 `X-Init-Bootstrap-Secret`（值为 `INIT_BOOTSTRAP_SECRET`）。服务初始化过后再丢失 `token_hash` 会直接 403，不能靠删 KV 绕过
- **Turnstile**：不带 token 的 `generate-reset-hash` 调用必须在 JSON body 里带 `cf_turnstile_response`（或 `turnstile_token`），服务端向 Cloudflare 校验；带有效 token 或带引导密钥的调用不需要
- 管理员邮箱变更验证码为 8 位数字，KV 只存哈希；按 token 指纹计数，10 分钟内错 5 次即锁定，换 IP 无法绕过
- 所有 `429` 响应都带 `Retry-After` 头（秒），便于客户端与代理退避重试
- 下载接口使用 Cache API 做边缘缓存，重复拉取不再读 KV；条件请求（`If-None-Match`）绕过缓存以保证 ETag 实时正确；上传/回滚成功后主动清除对应 type 的缓存，新内容立即可见
- 每次上传会保存一份带时间戳的快照（最多 5 份），可通过回滚接口恢复；上传成功响应会带 `version` 字段
- 请求体大小限制为 16MB，超出返回 `413`
- 所有接口均返回 CORS 响应头；预检 `OPTIONS` 请求返回 `204`，允许来源默认为 `*`，可通过可选 Worker 变量 `CORS_ORIGIN` 或 KV 键 `cors_origin` 配置（前者优先且预检不读 KV）
- 所有响应统一带 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 和保守的 `Content-Security-Policy`
- 写操作会输出结构化审计日志（含事件类型、时间、IP 等字段），可在 Cloudflare Workers Logs / `wrangler tail` 中追溯；5xx 与 `token_hash` 丢失会通过 Resend 发高信号告警邮件，同一事件 1 小时最多一封
- 状态码含义：

| 状态码 | 含义 |
| --- | --- |
| `400` | 参数缺失或格式错误 |
| `403` | token 无效、未生成或已被轮换；服务已初始化但 `token_hash` 丢失；首次初始化缺少引导密钥；Turnstile 校验失败；管理员邮箱变更验证码无效或已过期 |
| `404` | 请求的资源不存在（下载） |
| `413` | 请求体超过 16MB 限制 / 上传 payload 超过 8MB 限制 |
| `429` | 操作过于频繁（写接口限流 / 发送验证码 / 轮换 token 限流 / 验证码连续错误锁定） |
| `500` | KV 中缺少必需配置（生成 token） |
| `502` | 邮件发送失败（生成 token、发送验证码，响应体附带 `details` 字段） |

### 4.1 生成并发送 token

请求：

```http
POST /api/generate-reset-hash
X-Init-Bootstrap-Secret: <仅首次初始化/脚本调用时需要>
```

无 token 调用时请求体需带 Turnstile 结果：

```json
{
  "cf_turnstile_response": "<Turnstile widget 返回的 token>"
}
```

作用：

- 生成一个新的随机 token
- 计算 SHA-256 哈希并写入 KV
- 更新 `token_replace_time`，并置位 `token_initialized`
- 通过 Resend 向管理员邮箱发送 token
- 若当前存在未轮换的 token，需要提供该旧 token 才能完成轮换
- 轮换后旧 token 立即失效；新 token 在轮换周期内可重复使用
- 仅在**首次初始化**（`token_hash` 与 `token_initialized` 均不存在）时允许不带 token 调用，且必须带 `X-Init-Bootstrap-Secret`；一旦初始化过，`token_hash` 丢失会直接返回 `403`，防止删掉哈希或清空 KV 即获得重置权限

请求体（可选）：

```json
{
  "token": "your-token"
}
```

参数说明：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `token` | string | 否 | 旧 token。当前 token 未过期时需提供才能完成轮换，也支持字段名 `old_token`；缺失或验证失败将返回 403 |
| `cf_turnstile_response` | string | 否 | 无 token 调用时必填，Turnstile 校验结果；也接受 `turnstile_token` 字段 |
| `X-Init-Bootstrap-Secret` | header | 否 | 首次初始化必填；管理脚本带上它可跳过 Turnstile |

成功响应：

```json
{
  "success": true,
  "message": "Reset hash generated and sent to the admin email"
}
```

### 4.2 更改管理员邮箱

更改管理员邮箱需要两步：先向当前管理员邮箱发送验证码，再携带该验证码提交变更。

#### 4.2.1 发送验证码

请求：

```http
POST /api/send-admin-email-change-code
Content-Type: application/json
```

请求体：

```json
{
  "token": "your-token"
}
```

说明：

- 验证码为 8 位数字，会发送到当前管理员邮箱（`admin_email`）；KV 只存哈希
- 验证码 10 分钟内有效，变更成功后立即失效
- 同一验证码 1 分钟内不可重复发送（返回 `429`）
- 按 token 指纹计数，10 分钟内输错 5 次即锁定（返回 `429`），换 IP 也无法绕过；成功变更后自动清零

参数说明：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `token` | string | 是 | 当前有效 token |

成功响应：

```json
{
  "success": true,
  "message": "Verification code sent to the current admin email"
}
```

#### 4.2.2 提交邮箱变更

请求：

```http
POST /api/change-admin-email
Content-Type: application/json
```

请求体：

```json
{
  "token": "your-token",
  "new_admin_email": "new-admin@example.com",
  "code": "123456"
}
```

说明：

- `code` 为发送到当前管理员邮箱的验证码，验证通过后才会更新邮箱
- 验证码错误或已过期将返回 `403`
- 验证码使用后立即清除，不可重复使用
- 成功执行后，当前 token 仍然有效，可在轮换周期内继续使用

参数说明：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `token` | string | 是 | 当前有效 token |
| `new_admin_email` | string | 是 | 新的管理员邮箱，须为合法邮箱格式（如 `name@domain.com`） |
| `code` | string | 是 | 发送到当前管理员邮箱的验证码（8 位数字） |

成功响应：

```json
{
  "success": true,
  "message": "Admin email updated"
}
```

### 4.3 更改发件人邮箱

请求：

```http
POST /api/change-from-email
Content-Type: application/json
```

请求体：

```json
{
  "token": "your-token",
  "new_from_email": "no-reply@newdomain.com"
}
```

说明：

- 成功执行后，当前 token 仍然有效，可在轮换周期内继续使用
- 该接口可多次调用，直到 token 被轮换

参数说明：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `token` | string | 是 | 当前有效 token |
| `new_from_email` | string | 是 | 新的发件人邮箱，须为合法邮箱格式（如 `name@domain.com`） |

成功响应：

```json
{
  "success": true,
  "message": "Sender email updated"
}
```

### 4.4 上传 JSON 数据

请求：

```http
POST /api/upload-id
Content-Type: application/json
```

请求体：

```json
{
  "token": "your-token",
  "type": "item",
  "payload": {
    "name": "demo",
    "version": 1
  }
}
```

说明：

- `type` 支持 `item`、`buff`、`actor`
- 上传内容会被压缩为最小化 JSON 并保存到 KV
- 保存键名格式为 `data:{type}:{type}_map`
- `payload` 序列化后的字节数不得超过 8MB，超出返回 `413`
- 成功上传后，当前 token 仍然有效，可在轮换周期内继续使用

参数说明：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `token` | string | 是 | 当前有效 token |
| `type` | string | 是 | 数据类型，`item`、`buff`、`actor` 三选一；也可通过 URL 查询参数 `?type=` 提供 |
| `payload` | object | 是 | 要保存的数据，须为可被 JSON 序列化的对象 |

成功响应：

```json
{
  "success": true,
  "message": "item item_map saved"
}
```

### 4.5 下载 JSON 数据

请求：

```http
GET /api/download?type=item
```

查询参数说明：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `type` | string | 是 | 数据类型，`item`、`buff`、`actor` 三选一 |

响应：

- 成功时返回 HTTP `200`，响应体为保存的原始 JSON 内容
- `Content-Type: application/json`
- `Cache-Control: public, max-age=300`：KV 无法主动 purge，上传新数据后该层最多陈旧 5 分钟
- `ETag`：按响应内容计算的哈希；请求带上 `If-None-Match` 且内容未变时返回 `304`，省掉整包传输
- 未找到对应数据时返回 HTTP `404`：

```json
{
  "error": "item item_map not found"
}
```

### 4.6 回滚 JSON 数据

```http
POST /api/rollback-id
Content-Type: application/json
```

请求体：

```json
{
  "token": "your-token",
  "type": "item",
  "version": "1796709715752-1c33effc"
}
```

- `version` 来自上传成功响应里的 `version` 字段，格式为 `{13 位时间戳}-{8 位随机 hex}`
- 回滚会把对应快照写回当前值，并清除该 type 的边缘缓存
- 与写接口一样需要有效 token，并按回滚接口单独限流（60 秒最多 5 次）

成功响应：

```json
{
  "success": true,
  "version": "1796709715752-1c33effc",
  "message": "item item_map rolled back to 1796709715752-1c33effc"
}
```

## 5. 自动轮换 token

Worker 配置了 cron 触发器，默认每天 03:00 执行一次检查。

逻辑如下：

- 读取 KV 中的 `token_rotate_days`
- 若当前时间距离 `token_replace_time` 超过该天数，则自动生成一个新 token
- 生成的新 token 会重新写入 KV，并通过邮箱发送给管理员
- 轮换后旧 token 立即失效；新 token 在轮换周期内可重复使用

### 5.1 修改轮换周期

在 KV 中设置：

```bash
npx wrangler kv key put "token_rotate_days" "60" --binding=DESC_DATA --remote
```

说明：

- 轮换周期最小为 30 天
- 若配置值小于 30，会自动按 30 天处理

## 6. 示例请求

### 6.1 生成 token

```bash
# 首次初始化，或用管理脚本免 Turnstile 调用：
curl -X POST https://api.example.com/api/generate-reset-hash \
  -H "X-Init-Bootstrap-Secret: <你的 INIT_BOOTSTRAP_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{}'

# 无 token 且未带引导密钥时，需带 Turnstile 结果：
curl -X POST https://api.example.com/api/generate-reset-hash \
  -H "Content-Type: application/json" \
  -d '{"cf_turnstile_response":"<turnstile-token>"}'
```

### 6.2 上传数据

```bash
curl -X POST https://api.example.com/api/upload-id \
  -H "Content-Type: application/json" \
  -d '{
    "token": "your-token",
    "type": "item",
    "payload": {"name":"demo"}
  }'
```

### 6.3 下载数据

```bash
curl https://api.example.com/api/download?type=item
```

## 7. 常见问题

### 7.1 邮件发送失败

检查以下 KV 项是否已正确配置：

- `admin_email`
- `resend_api_key`
- `resend_from`

### 7.2 访问接口返回 403

通常是因为：

- token 未生成
- token 已被轮换（手动或自动轮换），提供的仍是旧 token
- 提供的 token 与当前 KV 中的 `token_hash` 不匹配

### 7.3 下载接口返回 404

说明对应的资源还未上传过，或者键名与当前 `type/id` 不匹配。

### 7.4 可重用 token 的安全提示

由于 token 在轮换周期内可重复使用，任何获取到 token 的人都可以持续上传/下载数据。请通过邮箱妥善保管 token，必要时可手动轮换或缩短 `token_rotate_days` 以降低风险。
