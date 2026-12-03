# Omni 工坊服务端

提供企业账号接入、组件与 Skill 包上传、版本管理、共享审核及下载 API。Workbench 桌面可以使用现有导出文件进行联调。业务路径使用 `/api/v1`。接口定义见 [OpenAPI](./openapi.yaml)。

联调分工与上线验收见[后续开发事项](#后续开发事项)。

## 本地启动

需要 Node.js 24 和 npm。在干净的工作目录中执行以下 PowerShell 命令。macOS 或 Linux 可用 `cp .env.example .env` 复制环境配置。

```powershell
npm ci
Copy-Item .env.example .env
npm start
```

服务默认监听 `127.0.0.1:3100`。`GET /healthz` 检查 HTTP 服务与 SQLite 连接。样例配置只在回环地址启用模拟 CAS。`ST-local-member-1` 和 `ST-local-member-2` 对应同一个普通成员，`ST-local-reviewer-1` 对应同租户审核人，`ST-local-other-1` 可用于验证跨租户访问。每张票只用一次。已经使用的票需要换用另一张，或在 `.env` 中为模拟身份配置新的票据字符串后重新启动。

```powershell
$api = 'http://127.0.0.1:3100/api/v1'
$session = Invoke-RestMethod -Method Post -Uri "$api/auth/cas/exchange" `
  -ContentType 'application/json' -Body (@{serviceTicket='ST-local-member-1'} | ConvertTo-Json)
$headers = @{Authorization="Bearer $($session.accessToken)"}
Invoke-RestMethod -Uri "$api/me" -Headers $headers
```

## 上传和审核联调

从桌面工坊导出 `.component.json` 或 Skill `.zip`。以下以 Skill 为例。先将 `$package` 改为实际导出路径，再运行上传命令。组件用 `kind='component'`，从元数据中移除 `version`，文件部件用 `application/json`。

```powershell
$package = Get-Item -LiteralPath './my-skill.zip'
$key = [guid]::NewGuid().ToString()
$metadataFile = Join-Path ([IO.Path]::GetTempPath()) "workshop-metadata-$key.json"
$metadata = @{
  kind = 'skill'
  version = '1.0.0'
  sizeBytes = $package.Length
  sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $package.FullName).Hash.ToLowerInvariant()
}
$metadata | ConvertTo-Json -Compress | Set-Content -Encoding utf8NoBOM -LiteralPath $metadataFile
curl.exe -sS -H "Authorization: $($headers.Authorization)" -H "Idempotency-Key: $key" `
  -F "metadata=@$metadataFile;type=application/json" `
  -F "file=@$($package.FullName);type=application/zip" "$api/uploads"
```

1. 按响应里的 `Location` 轮询 `GET /uploads/{uploadId}`。`validating` 表示校验中，`accepted` 带 `packageId` 和 `versionId`，`rejected` 带错误码和字段。客户端上传断线后应复用原 `Idempotency-Key`、元数据和附件。
2. `GET /packages?scope=mine` 和 `GET /packages/{packageId}/versions` 查看自有版本。给已有条目增加版本时，在 `metadata` 中填对应 `packageId`。组件发布版本取自包内 `manifest.version`，Skill 由上传人填写。
3. 作者调用 `POST /versions/{versionId}/actions`，提交 `{"action":"submit","expectedRevision":1}`。每次动作使用新的 `Idempotency-Key`，网络重试复用原键和原请求。之后的动作使用最新 `revision`。
4. 用审核人的票换取另一个会话。审核人从 `GET /admin/reviews` 取得待审版本，调用相同动作接口执行 `approve` 或带理由的 `reject`。
5. 同租户成员通过 `GET /packages?scope=shared` 浏览发布项，并用 `GET /versions/{versionId}/download` 下载原始文件。桌面以 `ETag` 中的 SHA-256 核对下载结果，再走现有导入确认流程。

## 生产配置与桌面对接

- **企业 CAS** 先注册工坊的 `CAS_SERVICE_URL`，确认 ST 签发、服务端验票地址和稳定身份字段。`CAS_SUBJECT_ATTRIBUTE` 未指定时使用 CAS 的 `<user>`。固定租户使用 `CAS_TENANT_ID`，多租户使用 IAM 可信属性及 `CAS_TENANT_MAP_JSON`。管理员从受信任的 `(tenantId, issuer, subject)` 配置中分配，调整配置后重启即生效。桌面进程只发送工坊专用 ST，后台以验票结果为身份来源。
- **会话** 工坊 Bearer Token 默认 30 分钟。续期用新的 ST，停用账号会撤销其全部会话，登出只撤销当前会话。客户端应在企业退出时清除工坊令牌。`GET /me` 返回本人资料，`PATCH /me` 只接收 `nickname`。
- **扫描** 生产启动必填 `WORKSHOP_SCAN_COMMAND`。服务会在参数末尾追加需要检查的文件路径。退出码 `0` 通过，`1` 拒绝，其余按扫描故障自动重试。开发配置允许跳过外部扫描，静态包校验仍然运行。
- **部署** 生产 API 通过反向代理提供 HTTPS，后端端口限制为内部可访问。确有信任链时配置 `WORKSHOP_TRUST_PROXY` 为代理 IP 或网段。在代理配置至少 64 MiB 加 multipart 开销的请求体上限，并禁记凭据、请求体和验票查询参数。默认每分钟每来源 IP 限制通用路由 300 次、换票 20 次、上传 10 次，按环境调整。
- **存储** 以单实例和持久化本地磁盘运行，每个数据目录由一个进程独占。目录包含 SQLite 数据库、暂存和私有对象，不能通过代理静态发布。开发和生产数据目录独立。等待校验和已持久化的包默认每租户 2 GiB，流式接收额外预留磁盘空间，默认最多同时接收 8 个包。失败暂存通常随任务清理，中断遗留的孤立文件由定时任务清理。备份需同时包含数据库和对象，建议停机后复制整个数据目录。
- **对接范围** 新接口用于带认证的完整包上传和下载。现有匿名 `/api/catalog/v1` 仍由原接入方提供。正式接入需确认企业 IAM 可为工坊签发 ST，并在桌面接入本仓接口。若 IAM 采用浏览器 CAS 回调，双方需补充回调和一次性授权码契约。

## 后续开发事项

### 一期必须完成

| 工作 | 负责方 | 验收标准 |
| --- | --- | --- |
| 企业 CAS 联调 | IAM、服务端 | 注册工坊专用服务，确认一次性票据的签发和验票方式、稳定用户标识、租户映射及首位管理员。真实企业账号可换取工坊会话。若 IAM 仅支持浏览器跳转，补充登录回调和一次性授权码流程。 |
| 桌面登录接入 | 桌面端 | 桌面主进程获取工坊票据并换取会话。验证会话过期、企业退出、账号切换和账号停用。 |
| 桌面上传与版本管理 | 桌面端 | 复用现有组件和 Skill 导出格式，支持首次上传、上传新版本、查看校验结果、断线重试和提交审核。 |
| 审核运营流程 | 服务端、运营 | 明确审核和下架的负责人，通过现有 API 或脚本处理待审、批准、驳回和下架。作者可以查看处理结果。 |
| 桌面共享目录与安装 | 桌面端 | 展示当前租户的已发布版本。下载后核对 SHA-256，再走现有安装确认流程。正确呈现同名冲突和版本下架。 |
| 部署与端到端验收 | 服务端、运维、测试 | 配置 HTTPS、文件扫描器、持久化存储和备份。用两类真实导出包跑通登录、上传、审核、下载和安装，覆盖重复上传、跨租户拒绝、账号停用和服务重启。 |

IAM 和服务端可先确认真实 CAS 与部署环境，桌面端可同时使用模拟账号接入上传和共享目录。正式环境联调时再按表中标准验收完整流程。

### 一期之后按需实现

- **管理后台**。为非技术同事提供账号管理、版本审核、下架和审计查询界面。
- **桌面更新体验**。支持已安装版本对比、更新提示、显式替换和回退。
- **容量扩展**。根据实际使用量评估对象存储、多实例部署和独立校验队列。

## 代码位置与验证

| 文件 | 负责内容 |
| --- | --- |
| `src/server.js`、`src/config.js` | 配置和进程启动，开发模式与生产模式隔离 |
| `src/auth.js` | CAS 验票、账号、会话、租户管理员权限 |
| `src/routes.js`、`src/registry.js` | 上传接收、目录查询、版本状态和审核权限 |
| `src/storage.js`、`src/jobs.js` | 文件暂存、摘要校验、持久化队列、扫描及清理 |
| `src/validators/` | 组件 JSON、Skill ZIP 和 Office 资源的静态格式规则 |
| `openapi.yaml` | 联调字段、响应、错误码和请求示例 |

```bash
npm test
npm run check
```

静态校验按现有桌面包格式实现。服务器额外拒绝损坏归档、伪装的原生可执行资源和宏文档。调整校验规则时，用两种桌面实际导出样本重新验证，并同步更新 OpenAPI 及对应测试。服务端收包和下载保留原始字节，包内 JavaScript、技能脚本及自动化权限由桌面的既有安全边界管理。
