
## Secrets

| 名称 | 必填 | 说明 | 示例 |
|---|---|---|---|
| `COOKIE_VALUE` | ✅*1 | remember_web cookie 值（从浏览器取，一年有效期） | `eyJpdiI6...` |
| `ACL_EMAIL` | ✅*1 | 账号邮箱（COOKIE_VALUE 失效时降级登录用） | `you@outlook.com` |
| `ACL_PASSWORD` | ✅*1 | 账号密码 | `***` |
| `SERVER_PAGE_URL` | ✅ | 服务器页完整 URL，多个换行/逗号分隔 | `https://aclclouds.com/server/YOUR_SERVER_ID` |
| `SERVER_ID` | ❌ | 仅服务器 ID，自动拼接 | `YOUR_SERVER_ID` |
| `TG_BOT_TOKEN` | ❌ | Telegram Bot Token | 
| `TG_CHAT_ID` | ❌ | 接收通知 Chat ID | 
| `GH_TOKEN` | ❌ | 
| `NODE_LINK` | ❌ |
