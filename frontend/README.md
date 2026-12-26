# 神人网前端

前台和管理后台使用 Vite、React、TypeScript 和 MUI。在仓库根目录安装并运行前端。

```bash
npm --prefix frontend ci
npm --prefix frontend run dev
```

Vite 默认把 `/api` 和 `/uploads` 代理到 `http://127.0.0.1:3000`。启动 Rust API 和设置数据库的方法见[仓库说明](../README.md)。

## 构建和部署

```bash
npm --prefix frontend run lint
npm --prefix frontend run build
```

产物在 `frontend/dist/`，部署到静态服务器并配置 SPA 路由回退。生产和开发的 `VITE_API_URL` 均默认为空。同源部署时请把 `/api` 和 `/uploads` 反向代理到后端。独立域名部署时，在构建前设置 API 源站，例如 `https://api.example.com`，并在后端配置前端的 `CORS_ORIGINS`。修改前端变量后需要重新构建。

| 页面 | 功能 |
| --- | --- |
| `/`、`/submit` | 公开语录、时间轴、投稿 |
| `/admin/setup`、`/admin/login` | 首次初始化、登录 |
| `/admin/quotes/review` | 待审、驳回、待绑定 |
| `/admin/quotes/list` | 已公开语录、定时发布 |
| `/admin/persons` | 人物、头像、关联语录转移 |
| `/admin/account` | 当前账号和密码 |
| `/admin/settings`、`/admin/settings/captcha` | 站点设置和人机验证 |
| `/admin/admins`、`/admin/api-keys` | 管理员与外部 API Key |

浏览器回归只在 CI 运行。本地用仓库根目录的 `npm test` 验证 API。
