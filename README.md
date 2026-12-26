# 神人网

神人网用 React 和 MUI 展示语录、接收投稿并管理审核。Rust 后端通过 Axum 和 SeaORM 提供 API，支持 SQLite 和 MySQL。前端使用 Vite 开发，生产环境由 Nginx 或 Pages 等静态服务托管。

## 目录

```
shenren/
  backend/                 # Axum API + SeaORM + migrations
  frontend/                # Vite + MUI
  Dockerfile               # API 镜像（Linux 二进制）
  docker-compose.yml       # 默认：应用连宿主机 MySQL
  docker-compose.mysql.yml # 可选：Compose 内再起 MySQL
  .github/workflows/       # Linux 二进制 + GHCR 镜像
  scripts/dev.ps1
  package.json
```

## 数据库

默认（开发，**不推荐生产**）：

```bash
DATABASE_URL=sqlite://data/shenren.db?mode=rwc
```

相对路径相对于 `backend/` 工作目录。启动时自动跑迁移并创建默认站点配置。

MySQL（生产）：**默认使用宿主机上已有的 MySQL**，不要用 Compose 再起一套，除非你显式加上 `docker-compose.mysql.yml`。

```bash
# 宿主机 MySQL（Compose 默认）
docker compose up -d --build
# 等价于 DATABASE_URL=mysql://shenren:shenren@host.docker.internal:3306/shenren

# 可选：用容器里的 MySQL（本地没有 MySQL，或 CI 手动/发版探测）
docker compose -f docker-compose.yml -f docker-compose.mysql.yml up -d --build
```

内置 MySQL 使用 `MYSQL_USER`、`MYSQL_PASSWORD`、`MYSQL_DATABASE` 和 `MYSQL_ROOT_PASSWORD`。在首次初始化数据卷前更换示例密码。应用优先读取显式的 `DATABASE_URL`。账号或密码含 URL 保留字符时，给应用提供经过百分号编码的完整连接串，给 MySQL 服务提供原始值。修改已有数据卷的环境变量不会自动修改库内账号。

### 从旧版升级

1. 停止全部旧版写入进程，备份数据库和头像目录，确认备份可恢复。SQLite 使用一致性备份，避免仅复制正在使用的主文件。先在隔离的备份副本演练升级，写入新数据前，在副本上执行只读的 [`preview_order.sql`](backend/migration/preview_order.sql)。它列出每组已通过语录的新旧相邻 ID，`review` 表示原链有变动，需对照备份核实。`person_id` 为空的记录还需重新绑定。保留原库备份直至确认顺序和内容。
2. 先启动一个新版实例。迁移会在库内建立排序字段、分页版本和会话版本。SQLite 会把旧发布时间转换成 UTC，MySQL 采用 `DATETIME(6)`，历史上已经丢失的小数秒无法恢复。迁移耗时随语录数量增长。
3. 检查 `GET /health/ready` 是否返回 `204`，再核对已公开、定时、待绑定三个队列以及原有置顶顺序，最后启动其他新版实例。数据库不可用时就绪检查会返回 `503`。
4. 如果旧版 SQLite 在换表时中断，程序会优先使用结构明确的原表恢复，暂存表保留为 `quotes_interrupted_backup`。来源不明确时会中止升级，请保留表和备份供核对。原排序链不完整时保留原指针，按仍能追踪的片段生成顺序。
5. 新排序无法无损转换回旧链表。回退时停掉新版并恢复升级前数据库与头像备份。请勿混用新旧实例。

## 后端

### 依赖

- Rust（stable）
- 热重载（开发）：`cargo install watchexec-cli`

### 运行

```powershell
cd backend
# 可选：复制并修改环境变量
# $env:DATABASE_URL = "sqlite://data/shenren.db?mode=rwc"
# $env:BIND_ADDR = "127.0.0.1:3000"
cargo run
```

热重载（改 `.rs` / `.toml` 后杀进程再编译启动，接近 Go air）：

```powershell
cd backend
watchexec -e rs,toml -r cargo run
```

默认监听 `http://127.0.0.1:3000`。

### 环境变量

| 变量 | 默认 | 说明 |
|------|------|------|
| `DATABASE_URL` | `sqlite://data/shenren.db?mode=rwc` | SQLite 或 MySQL |
| `DATABASE_MAX_CONNECTIONS` | MySQL `32` / SQLite `8` | 连接池上限 |
| `BIND_ADDR` | `127.0.0.1:3000` | 监听地址。非 loopback 时 Cookie 默认 `Secure` |
| `UPLOADS_DIR` | `uploads` | 头像目录（相对 backend cwd；不能是 `/` 或盘符根） |
| `LOG_ENABLED` | `true` | 是否启用控制台、系统文件和管理员审计日志。支持 `true/false`、`1/0`、`yes/no` |
| `LOG_LEVEL` | `info` | 普通日志最低等级，可选 `error` / `warn` / `info` / `debug` / `trace` |
| `LOG_TIMEZONE` | `UTC` | 日志时间及文件名日期使用的 IANA 时区名，例如 `Asia/Hong_Kong` |
| `COOKIE_SECURE` | 随监听地址 | 显式 `true`/`false` 可覆盖；非 127.0.0.1/`::1` 默认 `true` |
| `COOKIE_SAMESITE` | `Lax` | `Lax` / `Strict` / `None`（跨站前端用 `None`，且须 HTTPS） |
| `SESSION_TTL_SECS` | `43200` | 管理端会话空闲过期（秒） |
| `CORS_ORIGINS` | （空） | 额外允许的前端 Origin，逗号分隔。`http://localhost:*` 与 `http://127.0.0.1:*` 始终允许 |
| `REQUEST_TIMEOUT_SECS` | `15` | 请求超时秒数。进入数据库提交阶段后等待提交结果 |
| `MAX_CONCURRENCY` | `256` | 同时处理的请求上限 |
| `RATE_LIMIT_TRUST_PROXY` | `false` | `true` 时用 `CF-Connecting-IP` 或 `X-Forwarded-For` 最左一跳 |
| `RATE_LIMIT_HOME` / `_WINDOW` | `120` / `60` | 公开 GET `/api/site`、`/quotes`、`/persons` |
| `RATE_LIMIT_SUBMIT` / `_WINDOW` | `10` / `600` | `POST /api/submissions` |
| `RATE_LIMIT_LOGIN` / `_WINDOW` | `5` / `60` | `POST /api/admin/login`、`/setup` |
| `RATE_LIMIT_ADMIN` / `_WINDOW` | `120` / `60` | 其余 `/api/admin/*` |
| `RATE_LIMIT_UPLOADS` / `_WINDOW` | `240` / `60` | `GET /uploads/*` |

### 系统日志

日志启用时同时输出到控制台和文件。即使普通日志级别为 `warn` 或 `error`，管理员审计文件仍会记录成功和失败。通用运行及 HTTP 摘要写入 `data/logs/system-YYYY-MM-DD-NNN.log`，登录、退出和后台写操作写入 `data/logs/admin/audit-YYYY-MM-DD-NNN.log`。审计日志不会重复写入系统文件。

每个文件最大 `1 MiB`，达到上限后递增三位分段号；日期按 `LOG_TIMEZONE` 计算。程序启动和跨日首次写入时自动清理 30 天前、且符合上述命名规则的日志。日志初始化失败会阻止启动，运行期写盘失败则降级到 `stderr`。

请求日志只记录方法、不含查询参数的路径、状态、客户端 IP 和耗时。管理员审计日志只记录操作者、动作、目标 ID 和结果，不记录请求体、言论正文、密码、Cookie、Session、Authorization、完整 API Key 或验证码密钥。

## 前后端一起开发

根目录：

```powershell
npm install
npm --prefix frontend ci
cargo install watchexec-cli   # 若尚未安装
.\scripts\dev.ps1
# 或
npm run dev
```

- 前台：`npm --prefix frontend run dev`（`VITE_API_URL` 为空时，`/api` 与 `/uploads` proxy 到 `127.0.0.1:3000`）
- 后台：`watchexec -e rs,toml -r --cwd backend cargo run`（只提供 API，不返回 HTML）

Node.js 使用 22.13 或更高版本。只启动后端可在根目录运行 `npm run dev:backend:once`，与热重载使用同一工作目录。

前台与管理后台均支持跟随系统、浅色和深色三种外观模式。默认跟随系统，手动选择会保存在浏览器中；原有深色外观作为夜间模式保留。

### 前端环境变量

Vite 会在**构建时**写入 `VITE_*`（Cloudflare Pages 在项目环境变量里设置即可覆盖）。

| 变量 | 默认 | 说明 |
|------|------|------|
| `VITE_API_URL` | 开发和生产均为空 | API 源站，不带路径。留空使用同源，生产时配置反向代理 |

本地覆盖：复制 `frontend/.env.example` 为 `frontend/.env.development.local`，不要提交。

## 生产

```powershell
cd backend
$env:DATABASE_URL = "mysql://user:pass@host:3306/shenren"
$env:COOKIE_SECURE = "true"
$env:COOKIE_SAMESITE = "None"
$env:CORS_ORIGINS = "https://your.pages.example"
$env:LOG_TIMEZONE = "Asia/Hong_Kong"
cargo run --release
```

在仓库根目录运行 `npm --prefix frontend ci && npm --prefix frontend run build`。将 `frontend/dist` 部署到静态服务器，设置前端路由回退到 `index.html`。同源部署时需要代理 `/api` 和 `/uploads`。

使用单独 API 源站时，在前端构建环境设置 `VITE_API_URL=https://api.example.com`，把前台准确的 Origin（含协议与非默认端口）写入后端 `CORS_ORIGINS`。跨站使用 Cookie 时需要 HTTPS、`COOKIE_SAMESITE=None` 和 `COOKIE_SECURE=true`。浏览器仍可能限制第三方 Cookie。Compose 默认启用 Secure，纯 HTTP 本地调试时可配 `COOKIE_SECURE=false` 和 `COOKIE_SAMESITE=Lax`。

使用 Docker 部署 API 时，下面的命令默认连接宿主机 MySQL。

```bash
export DATABASE_URL=mysql://user:pass@host.docker.internal:3306/shenren
export COOKIE_SECURE=true
export COOKIE_SAMESITE=None
export CORS_ORIGINS=https://your.pages.example
docker compose up -d --build
```

## 测试

独立套件在 `e2e/`（不改后端源码）：**API**（`e2e/api`）+ **浏览器**（`e2e/web`）。

本地默认只跑 API（不起浏览器、不起 Vite）：

```powershell
npm --prefix e2e ci
npm test
```

测试启动器从 `backend/target/debug` 运行当前版本二进制，每次创建独立的 `e2e/.tmp/runtime-<UUID>` 目录和新 SQLite 库。服务退出后仅清理本次运行的目录（包括测试会话、日志和上传文件）。端口被占用时可通过 `E2E_API_URL` 指定其他本机空闲端口。保持 `E2E_REUSE_SERVER` 关闭，避免在日常开发服务上写入测试数据。

迁移测试必须使用专用空库。从 `backend/` 运行 `cargo test --locked -p migration --test migrations`，设置 `TEST_DATABASE_URL` 指向空 SQLite 文件或专用 MySQL 空库。不设置时所有迁移测试使用独立的 SQLite 内存库。重复测试请重新建立专用空库。

本地 MySQL 业务测试使用 `127.0.0.1:3306` 的专用空库 `shenren_test_e2e`，在执行 `npm test` 前设置 `E2E_MYSQL=1` 和 `E2E_MYSQL_PASSWORD`。可通过 `E2E_MYSQL_USER`、`E2E_MYSQL_PORT` 和 `E2E_MYSQL_DATABASE` 选择专用账号、端口和含 `_test_` 的库名。启动器会检查测试库为空，禁止对生产服务执行。故障注入用例会另外启动隔离的 SQLite 实例。

## CI

- `test.yml` 在 SQLite 与 MySQL 8.4 专用空库上验证历史迁移和业务行为，执行 Rust、前端 lint、生产构建和 E2E 类型检查。浏览器只在 CI 通过 `npm --prefix e2e run test:ci` 与 API 一起运行。
- `build.yml` 复用同一提交的测试工作流，成功后才构建 Linux 二进制和镜像。

| 事件 | 推镜像 | 镜像 tag | MySQL 冒烟 | Release 附件 |
|------|--------|----------|------------|--------------|
| `push` / 同仓库 PR | 会 | `dev-sha-<short>`，PR 另有 `dev-pr-N` | 否 | 否 |
| 手动 `workflow_dispatch` | 默认会 | `dev-sha-<short>` + `dev-manual` | 默认会 | 否 |
| **任意 Release**（含预发布） | 会 | **Release 的 tag 名**（正式版另打 `latest`） | 会 | 会 |
| 预发布改为正式版 | 会 | 补打 `latest` | 会 | 会 |

开发镜像默认保留最近 10 个。发布完成后按仓库串行清理，删除前重新读取版本及 Release 保护名单。标签变化、状态不明、命中保护名单或含 `latest` 的版本都会保留。`DRY_RUN=true` 仅预览清理候选项。Fork PR 不推 GHCR。

镜像：`ghcr.io/<owner>/<repo>`。手动运行可取消「Use Compose MySQL」以跳过探测。

## 发布、排序和引用

- 旧数据、新增语录及投稿都遵循相同公开规则。只有审核通过、已绑定人物且发布时间已到的语录才会出现在首页、检索、外部列表和随机接口。时间按 RFC3339 传入，转换为 UTC，年份为 1000 至 9999，最多保留微秒。页面按浏览器本地时间显示。每次读取根据当前时间判断，无需额外定时任务。
- 置顶与普通语录分别排序。省略 `published_at` 时新增使用服务端时间，编辑保留原时间。只改正文保留手工位置。更改时间、置顶分组或设置 `clear_position=true` 时按时间重新插入。用 `place_before_id` 或 `place_after_id` 选择同组参考项，二者互斥。
- 分页从 1 开始。站点语录每页最多 200 条，人物和外部 API 每页最多 100 条。公开语录响应含 `version`，跨页变化时从第一页重新获取。后台移动、排序、审核通过和修改可附上对应列表的 `revision`，过期返回 `409`。排序成功会返回新版本。
- 引用保存插入时的姓名、人物 ID 和正文快照。正文按 Markdown 处理，保留代码及普通比较符，过滤 HTML 标签，链接协议限制为 HTTP、HTTPS 和 mailto。

## 站点 API

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/site` | 站点信息（含 `allow_propose_person`） |
| GET | `/api/quotes?page=&page_size=` | 已通过言论（与首页展示顺序一致） |
| GET | `/api/persons` | 神人列表，支持 `q`、`limit` 和 `page` |
| POST | `/api/submissions` | 投稿（按 IP 内存限流） |
| GET | `/uploads/...` | 头像静态文件 |

投稿提出新神人时可传 `proposed_person_qq`。管理端创建或更新神人、审核时可在 multipart 中传 `qq`，JSON 审核也支持 `qq`。**头像链接含完整 QQ 号，公开页面和 API 的访问者都能看到。** 投稿、新增或更换 QQ 头像、审核采用提议的 QQ 头像时均需显式传入 `qq_public_confirmed=true`。应用保存 CDN 地址。

```text
https://q2.qlogo.cn/headimg_dl?dst_uin=<QQ>&spec=0
```

## 外部语录 API v1

外部 API 使用管理后台生成的 API Key，调用时通过 `Authorization: Bearer <key>` 传入。完整 Key 只在创建响应中显示一次，数据库仅保存 SHA-256 哈希和前缀。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/v1/quotes` | 按首页顺序分页获取已通过语录 |
| GET | `/api/v1/quotes/random` | 随机获取一条已通过语录；无匹配项时返回 `404` |

分页接口参数：

| 参数 | 默认 | 说明 |
|------|------|------|
| `page` | `1` | 从 1 开始 |
| `page_size` | `20` | 1-100 |
| `from` | 无 | RFC3339 时间，包含边界，按 `published_at` 筛选 |
| `to` | 无 | RFC3339 时间，包含边界，按 `published_at` 筛选 |
| `person_id` | 无 | 为后续版本预留；v1 传入会明确返回 `400` |

随机接口支持相同的 `from`、`to` 和预留 `person_id` 参数。

```bash
curl -H "Authorization: Bearer srk_xxx" \
  "https://api.example.com/api/v1/quotes?page=1&page_size=20"

curl -H "Authorization: Bearer srk_xxx" \
  "https://api.example.com/api/v1/quotes/random?from=2026-01-01T00%3A00%3A00Z"
```

每个 Key 可独立设置：

- 滑动窗口频率 `N / window_seconds`，留空表示不限。
- 总额度只在成功返回至少一条语录的 GET 上扣一次。HEAD、空页、404、服务端错误和超时均不扣。使用量持久化到数据库，留空不限额。频率限制单独按请求计算，重命名或重置累计用量不会清空频率窗口。
- IP 白名单，支持精确 IP 和 CIDR。
- 来源域名白名单，按 hostname 匹配并忽略协议、端口、大小写和末尾点；`example.com` 精确匹配，`*.example.com` 只匹配子域。
- 单实例并发上限。频率与并发状态保存在当前进程内，多实例部署时各实例独立计算。

响应可能包含 `X-RateLimit-Limit`、`X-RateLimit-Remaining`、`X-RateLimit-Reset`、`X-Quota-Limit` 和 `X-Quota-Remaining`。触发限制时返回 `429`，频率或并发限制还会尽可能返回 `Retry-After`。

## 管理 API

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/admin/bootstrap-status` | 是否需要初始化 |
| POST | `/api/admin/setup` | 无管理员时创建超管并登录 |
| POST | `/api/admin/login` / `logout` | Cookie Session（HttpOnly + SameSite=Lax） |
| GET/PUT | `/api/admin/me` | 获取或修改当前管理员的用户名/密码 |
| CRUD | `/api/admin/persons` | 神人（multipart 头像） |
| CRUD | `/api/admin/api-keys` | 外部 API Key 与限制配置 |
| POST | `/api/admin/api-keys/:id/reset-usage` | 重置 Key 的持久化使用量 |
| GET/PUT | `/api/admin/settings` | 系统设置中的站点配置 |
| GET/PUT | `/api/admin/captcha` | 人机验证厂商与账号修改验证开关 |
| GET/POST | `/api/admin/admins` | 列表和新增，仅超级管理员 |
| PUT/DELETE | `/api/admin/admins/:id/role`、`/api/admin/admins/:id` | 修改角色或删除。禁止修改自己角色、删除自己或移除最后一位超管 |
| POST | `/api/admin/persons/:id/transfer` | 传 `target_id` 转移全部状态的语录。仍有关联的删除返回 `409` 和数量 |
| GET/POST | `/api/admin/quotes` | 列表和新增。列表 `status` 可选 `pending`、`rejected`、`unbound`、`approved`、`scheduled` |
| PUT/DELETE | `/api/admin/quotes/:id` | 修改、重新绑定或删除，绑定保留审核状态 |
| POST | `/api/admin/quotes/reorder` | 传 `ids` 和可选版本，按页内原位置重排 |
| POST | `/api/admin/quotes/:id/move` | 传 `direction` 为 `up` 或 `down` |
| POST | `/api/admin/quotes/:id/approve`、`approve-json` | multipart 或 JSON。可传 `person_id`、新人物名称、时间和插入位置。头像文件可选 |
| POST | `/api/admin/quotes/:id/reject`、`resubmit` | 驳回待审记录，或将驳回记录重新送审。重复决定返回 `409` |

头像支持 JPEG、PNG、GIF 和 WebP，最大 5 MiB，宽高各不超过 4096 像素。创建时未提供头像会生成姓名首字头像。编辑时留空保留原图，传 `reset_avatar=true` 可恢复首字头像。

账号、站点设置、验证码配置和 API Key 管理由超级管理员维护，普通管理员也可修改自己的账号。用户名为 1 至 64 个字符，新密码为 6 至 128 个字符且不能全为空白，按 Unicode 码点计数。密码使用 Argon2。修改账号时必须提交当前密码，空新密码表示只改用户名。改密成功后所有设备重新登录。会话使用进程内存，多实例部署需保持会话粘性。

验证码设置只返回 `secret_configured`。保留原私钥时传 `keep_secret=true`，并保持厂商和站点密钥不变。切换厂商或站点密钥时必须提交新的私钥。配置厂商后投稿需要人机验证，账号修改验证由独立开关控制。
