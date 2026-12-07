# ACLClouds 自动续期 (Node.js + Playwright)

为 [ACLClouds](https://aclclouds.com) 免费 Discord Bot 服务器（Free 档，4 天一续）做的自动续期。浏览器登录 + 浏览器续期，到期时间从页面读取。

## 原理

1. 预检：先 GET `/dashboard`（带 `COOKIE_VALUE`）取得 `__Host-aclclouds_session` + `XSRF-TOKEN`，再带齐 cookie 调 `GET /api/client/hosting/apps/<id>` 读 `renews_at` + `plan.renew_window_days`；未进入续期窗口（到期前 2 天）直接跳过，不开浏览器、不发通知。
2. 登录：注入 `COOKIE_VALUE`（remember_web cookie 值），或账密登录 `ACL_EMAIL` + `ACL_PASSWORD`。
3. 续期：进服务器页，点 Renew；到期信息兼容新 UI（`div.srv-hp-row--expiry` / `section.hp-renew-banner`，多语言 `Time remaining / Temps restant / 剩余时间` 及 `3j 23h`），刷新后对比到期时间判断成功；Cookie 同意弹窗通过注入 `acl_consent` cookie + 运行时按钮兜底自动处理，不会被误判为续期确认框。
4. 通知：仅在浏览器实际启动续期后推送 Telegram（成功 / 失败 / 待确认）。

## Secrets

| 名称 | 必填 | 说明 | 示例 |
|---|---|---|---|
| `COOKIE_VALUE` | ✅*1 | remember_web cookie 值（从浏览器取，一年有效期） | `eyJpdiI6...` |
| `ACL_EMAIL` | ✅*1 | 账号邮箱（COOKIE_VALUE 失效时降级登录用） | `you@outlook.com` |
| `ACL_PASSWORD` | ✅*1 | 账号密码 | `***` |
| `SERVER_PAGE_URL` | ✅ | 服务器页完整 URL，多个换行/逗号分隔 | `https://aclclouds.com/server/YOUR_SERVER_ID` |
| `SERVER_ID` | ❌ | 仅服务器 ID，自动拼接 | `YOUR_SERVER_ID` |
| `TG_BOT_TOKEN` | ❌ | Telegram Bot Token | `123456:AAA-xxx` |
| `TG_CHAT_ID` | ❌ | 接收通知 Chat ID | `123456789` |
| `GH_TOKEN` | ❌ | classic PAT（`repo` + `workflow`），续期后自动回写轮换的 remember_web；不配则需手动更新 COOKIE_VALUE | `ghp_...` |
| `NODE_LINK` | ❌ | 代理节点（vless/hy2/vmess/trojan/tuic/anytls/socks5），配了则 workflow 起 sing-box，不通自动直连 | `vless://...` |

> *1：`COOKIE_VALUE` 与 `ACL_EMAIL+ACL_PASSWORD` 二选一，优先 `COOKIE_VALUE`。
>
> `AUTO_UPDATE_STATE`（仓库 Variable，默认 `true`）：续期成功后若 remember_web 轮换，自动写回 Secret `COOKIE_VALUE`；需同时配置 `GH_TOKEN`。
>
> 站点页面为法语，脚本按法语/英语双语文案匹配；`LOCALE` 默认 `fr-FR`（可用环境变量覆盖）。

### 如何取 COOKIE_VALUE

1. 登录 aclclouds.com，按 F12 → Application → Cookies
2. 找 `remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d`，复制其 value
3. 粘贴为 GitHub Secret 值

COOKIE_VALUE 失效信号：日志出现 `COOKIE_VALUE 已失效，降级为账密登录`，需重新录制更新 Secret。

## 部署

 1. 新建 GitHub 仓库，把本目录文件推上去。
 2. Settings → Secrets and variables → Actions 配好上表 Secrets。
 3. Actions 启用工作流，手动跑一次看日志。定时为每 3 天巡检一次（`renew.yml` cron `0 0 */3 * *`，UTC 0:00 = 北京 8:00）：未到续期窗口由 API 预检直接跳过（不开浏览器、不发通知）；任意连续 2 天必含一个奇数日，2 天窗口必命中。

## 本地调试

```bash
npm install
node --check renew.js
set COOKIE_VALUE=eyJpdiI6...
set SERVER_PAGE_URL=https://aclclouds.com/server/YOUR_SERVER_ID
set DRY_RUN=true
set HEADLESS=false
npm start
```

## 已知缺口

- 新 UI 续期确认框选择器基于 2026-12-07 录制（`div.srv-modal` / `[role=dialog]`，排除 Cookie 同意框）；若改版后出现 `NO_BUTTON` 或确认失效，贴运行截图+补录制。
- 账密登录（`ACL_EMAIL` + `ACL_PASSWORD`）结构已由 AgentScribe 751a24bb 抓包确认：`#username` + `#password` + `cap-widget` + `button.auth-submit-btn`，可直接使用；仍建议优先用 `COOKIE_VALUE`（免 cap 验证，更快）。
