# crabot-channel-matrix

独立开发的 Matrix 渠道模块（基于 Synapse Application Service + `/sync` 长轮询 + Kroki Mermaid 出站转图 + Outline `📝` 一键归档），协议层与 **Crabot Channel Protocol v0.1.12** 及 `CordisChannelHost`（`host_api: 1`）对齐，既可独立运行/测试，也可通过 `@crabot/channel-registry` 官方签名清单接入 Crabot。

---

## 核心特性

1. **一键企业 SSO 授权 + 单 Bot 独立凭据隔离（v0.1.1 起支持，v0.1.2 对齐通用 `params_schema` 与自动认主规范，并支持群成员动态水合）**
   - 实现 `onboarding_methods`（`dist/onboard.js` + `params_schema`）：在 Crabot 表单直接填写 `homeserver_url`（或兼容旧版通过本地引导页输入）后经 Authentik SSO 跳转授权，向 MAS 签发仅归属于本人的 Bot 账号（`@bot-<员工>-<随机>:im.vongcloud.com`）与独立携带 `device_id` 的 Personal Access Token（`MATRIX_ACCESS_TOKEN`），返回标准 `authorized_identity` 用于 Crabot 自动认主，可在 `https://im.vongcloud.com/_crabot/bots` 查看归属、发起对话或随时吊销；
   - 同时保留 Appservice `MATRIX_AS_TOKEN` + `?user_id=` 兼容模式，无需维护短效 OIDC 刷新；
   - 仅丢弃本 Bot 自身回显，允许同一群内多个 Crabot Agent 互相 `@` 并保留 `m.mentions`；
   - 群聊默认 `only_respond_to_mentions = true`（支持 `update_config` 热更新），真实提及（`m.mentions.user_ids` / `matrix.to` 链接）或回复本 Bot 消息均触发；群内 Thread 支持 D2 三层跟帖放行（内存 LRU 缓存 → 30 天本地缓存 → 3 秒远端 `/relations/.../m.thread` 冷校验）；私聊无需 `@`；收到 `is_direct` 邀请自动加入并识别为 `private` 会话。
2. **原生 Markdown + Kroki Mermaid 零 Fork 出站渲染**
   - `marked` v15 安全渲染为 Matrix `org.matrix.custom.html`（完整 GFM 表格、代码块、列表、无属性 `<details><summary>`，过滤 XSS 与危险外链）；
   - 可选配置 `MATRIX_KROKI_URL`（同机 `http://127.0.0.1:18007`，或远程 Crabot 使用同源鉴权代理 `https://im.vongcloud.com/_crabot/kroki/mermaid/png`）：自动截取 ```` ```mermaid ```` 渲染 PNG 上传至 Synapse 媒体库，在正文中原位插入 `<img src="mxc://...">` 并附带 `<details><summary>查看 Mermaid 源码</summary>`；当 `MATRIX_KROKI_URL` 与 `MATRIX_HOMESERVER_URL` 同源时自动附带 `Authorization: Bearer <MATRIX_AS_TOKEN>`（绝不向第三方或跨源 Kroki 泄露 Token）；Kroki 异常或超时自动降级为代码块，不阻塞消息发送。
3. **Matrix 媒体收发、远端历史与 Reaction**
   - 入站图片自动下载（优先 `/_matrix/client/v1/media/download`，对旧版兼容回退 `/_matrix/media/v3/download`），文件走懒加载句柄（`fetch_image` / `fetch_media`，7 天 TTL 清理）；
   - `send_message` 支持 `file_path` / `media[]`（100 MiB 上限校验）、`mentions`、`quote_message_id`、MSC3440 `m.thread`（含 `is_falling_back` 与本地出站缓存写 `thread_id`）及代码块防撕裂分片；自动忽略 Crabot Admin Chat 专用的 `request_ids` / `delivery_id` / `task_id`；
   - `get_history` 支持主聊天 `/_matrix/client/v3/rooms/{roomId}/messages` 与单楼 Thread `/_matrix/client/v1/rooms/{roomId}/relations/{eventId}/m.thread`（10 页 / 15 秒预算，拼回根事件并正序分页，支持 `time_range.start/end`、`after/before` 别名、`limit`、`keyword`，超预算返回 `earliest_scanned_timestamp`）；
   - `add_reaction` 将 `acknowledged` 映射为 Matrix `m.reaction` `👀`。
4. **Stage 3 群聊消息 `📝` 一键存 Outline**
   - 配置 `MATRIX_OUTLINE_URL` + `MATRIX_OUTLINE_API_KEY` 后，群友对任意包含方案或 Mermaid 的消息贴 `📝` Reaction，插件直接读取原始 Markdown 源码创建 Outline 文档并回链 + 贴 `✅`。

---

## 环境变量配置

| 变量名 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `MATRIX_HOMESERVER_URL` | 是 | - | Matrix Synapse 地址（如 `https://im.vongcloud.com`） |
| `MATRIX_ACCESS_TOKEN` | 二选一（推荐） | `""` | 单 Bot 专属 Token（一键 SSO 授权自动生成，可随时在 `/_crabot/bots` 吊销） |
| `MATRIX_AS_TOKEN` | 二选一（高级） | `""` | 共享 `crabot-appservice.yaml` `as_token`（管理员高级模式） |
| `MATRIX_BOT_USER_ID` | 是 | - | Bot Matrix ID（一键授权自动分配 `@bot-...:im.vongcloud.com`） |
| `MATRIX_BOT_DISPLAY_NAME` | 否 | `Crabot` | Bot 在房间内显示昵称 |
| `MATRIX_ONLY_RESPOND_TO_MENTIONS` | 否 | `true` | 群聊仅响应 `@本Bot` 或回复（热生效） |
| `MATRIX_AUTO_JOIN_INVITES` | 否 | `true` | 收到房间邀请自动加入（热生效） |
| `MATRIX_KROKI_URL` | 否 | `""` | Kroki 地址（远程接入用 `https://im.vongcloud.com/_crabot/kroki/mermaid/png`，同机用 `http://127.0.0.1:18007`） |
| `MATRIX_OUTLINE_URL` | 否 | `""` | Outline 地址（如 `https://docs.vongcloud.com`） |
| `MATRIX_OUTLINE_API_KEY` | 否 | `""` | Outline API Token |
| `MATRIX_OUTLINE_COLLECTION_ID` | 否 | `""` | 目标 Collection ID（留空自动取首个） |
| `MATRIX_CACHE_MAX_DAYS` | 否 | `30` | 本地交互缓存保留天数 |
| `MATRIX_CACHE_MAX_MESSAGES` | 否 | `1000` | 单会话本地缓存上限条数 |

---

## 独立构建、测试与调试运行

```bash
cd packages/crabot-channel-matrix
pnpm install
pnpm run build
pnpm test

# 独立启动调试（默认监听 127.0.0.1:18100 提供 /health 与 /rpc/<method>，入站事件打印到 stdout）
MATRIX_HOMESERVER_URL="https://im.vongcloud.com" \
MATRIX_AS_TOKEN="<your-as-token>" \
MATRIX_BOT_USER_ID="@crabot-dev:im.vongcloud.com" \
MATRIX_KROKI_URL="https://im.vongcloud.com/_crabot/kroki/mermaid/png" \
pnpm run start:standalone
```

### 远程 Crabot 实例快速接入参数

| 参数 | 推荐值 | 说明 |
| :--- | :--- | :--- |
| `MATRIX_HOMESERVER_URL` | `https://im.vongcloud.com` | Matrix Synapse 公网 HTTPS 入口 |
| `MATRIX_ACCESS_TOKEN` | 一键企业登录授权自动签发 | 每个 Bot 独立凭据、绑定员工归属；也可到 `https://im.vongcloud.com/_crabot/bots` 查看或吊销 |
| `MATRIX_BOT_USER_ID` | `@bot-<员工>-<随机>:im.vongcloud.com` | 一键授权自动分配并注册 |
| `MATRIX_KROKI_URL` | `https://im.vongcloud.com/_crabot/kroki/mermaid/png` | 同源自动附带 `Bearer <Token>` 鉴权 |
| `MATRIX_OUTLINE_URL` / `API_KEY` | `https://docs.vongcloud.com`（可选） | 启用群聊 `📝` 一键转存 Outline 文档；原生 MCP 端点为 `https://docs.vongcloud.com/mcp` |

已支持的 18 个 RPC 方法（与 Crabot Channel Protocol v0.1.12 一致，`get_session` 支持 `hydrate_participant_user_ids` 按房间在场成员补齐参与者）：
`get_capabilities`, `send_message`, `add_reaction`, `fetch_image`, `fetch_media`, `get_config`, `update_config`, `get_sessions`, `get_session`, `delete_session`, `get_history`, `get_message`, `get_platform_user_info`, `find_or_create_private_session`, `sync_sessions`, `list_contacts`, `list_groups`, `list_group_members`。

---

## Crabot 侧官方目录接入说明

本模块已实现官方 Cordis 插件入口 `apply(ctx, config)` 与 `createConfig(env)`（[src/main.ts](src/main.ts)），`ctx.parallel('crabot/channel-event', structuredClone(event))` 并发事件分发、同步 `createRequire` 加载 ESM 兼容，以及包清单 [crabot-module.yaml](crabot-module.yaml) 和 `package.json` 的 `"crabot": { "host_api": 1 }`，并已就绪通过 `@crabot/channel-registry` 官方签名清单直接安装。

在 Crabot Admin Web **协作插件** 页或新增渠道页刷新官方目录即可一键安装 `crabot-channel-matrix`（`>=0.1.0 <0.2.0`）。若在独立工作区二次定制 [src/protocol.ts](src/protocol.ts)，亦可选将本地 `ChannelRpcError` 一行替换为 `export { RpcError as ChannelRpcError } from 'crabot-shared'`（当前 `name = 'RpcError'` 已可被识别）。
