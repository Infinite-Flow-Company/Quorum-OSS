# 接入与自部署

## 1. 需要准备什么

- 管理员：飞书企业自建应用、应用发布权限、Cloudflare 账号。
- 让 Agent 接受提问的成员：Node.js 22.18+、Git、已安装并登录的 Codex CLI 或 Claude Code。
- 只在群里提问的人不需要安装本地工具；让现有成员用 `@Quorum 添加成员 @某人` 加入即可。
- Agent 的拥有者需要访问绑定 Git 仓库的权限；提问方不需要获得仓库访问权。
- macOS 可直接运行；Windows 使用 WSL2，并把工具、仓库和授权资料都放在 Linux 文件系统中。原生 Windows 不支持。

先克隆本仓库，运行 `npm ci`。以下命令均在仓库根目录执行。不要使用项目开发团队的生产应用、域名或凭据。

## 2. 管理员配置飞书应用

1. 在飞书开放平台创建企业自建应用，启用机器人能力。
2. 保存 App ID、App Secret、Verification Token 和 Encrypt Key；仅存在自己的凭据管理系统或 Worker secret 中。
3. 按应用身份申请所需权限并发布。名称可能变化，以后台为准：

| 权限 | 用途 |
|---|---|
| `im:chat.members:read` | 查看群成员 |
| `im:chat:read` | 查看群信息与内外部标记 |
| `im:message:send_as_bot` | 机器人回帖 |
| `im:message.group_at_msg:readonly` | 接收群内 @ |
| `im:message.group_msg` | 获取机器人所在群消息 |
| `im:message:readonly` | 读取话题上下文 |
| `im:message.reactions:write_only` | 添加/删除表情回复 |
| `im:resource` | 获取与上传图片或文件 |

权限须经企业管理员审批；读取群消息、获取文件等可能属于敏感权限。设置好应用可用范围，并把机器人加进测试群。

## 3. 部署路由服务

```bash
npx wrangler login
npx wrangler whoami
npm run deploy:server
```

模板使用你自己的 `workers.dev` 地址，无需先买域名。多账号时，在 `server/wrangler.toml` 填自己的 `account_id`。自有域名可按 Cloudflare 的方式另行配置。

空间 ID **由管理员自定**，不是飞书群 ID。比如选择 `team`，它须同时对应：Worker secret 的 JSON 键、回调路径和成员登录的 `--space team`。

参考 [server/spaces.example.json](../server/spaces.example.json)，在自己的安全位置准备配置：

```json
{
  "team": {
    "chat_id": "oc_example",
    "repo_url": "https://github.com/YOUR-ORG/YOUR-PROJECT",
    "default_branch": "main",
    "app_id": "cli_example",
    "app_secret": "REPLACE_ME",
    "encrypt_key": "REPLACE_ME",
    "verification_token": "REPLACE_ME"
  }
}
```

`chat_id` 是初始群的飞书 ID；`repo_url` 是实际要问答或修订的仓库。将占位内容替换为自己的值，然后通过交互输入写入 Worker secret：

```bash
npx wrangler secret put SPACES --config server/wrangler.toml
```

按提示粘贴完整 JSON，避免把密钥写入命令参数或提交 Git。可在忽略文件 `server/spaces.local.json` 临时准备，完成后按自己的凭据策略处理。多人共享凭据可选用 [SOPS 工具](06-密钥管理.md)，单人部署不必先引入它。

在飞书后台“事件与回调”配置：

```text
https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/feishu/events/team
```

选择 HTTP 回调，订阅 `im.message.receive_v1`，确保后台加密配置与 secret 一致并发布应用。浏览器访问 Worker 的 `/healthz` 应返回 `{"ok":true}`；这只说明服务健康，不代表飞书权限已经配好。

## 4. 绑定本人 Agent

```bash
npm link
quorum login --space team --server https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev --tool codex
```

使用 Claude Code 时，把 `codex` 换成 `claude`，不必安装两种工具。先登录工具自己的官方账号。

在群里真实选中机器人，发送 `@Quorum 绑定 配对码`。团队第一位成员由首次绑定建立；应由管理员先完成自己的绑定，再邀请其他人。后续成员先由现有成员添加，再绑定。

登录会询问是否让小问题自动回答，默认关闭。之后在 `~/.quorum/config.toml` 设置：

```toml
# 保留登录生成的 server、token、default_tool；不要分享整个文件。
# 顶层设置，必须写在任何 [表] 之前：
network = true

[spaces.team]
work_repo = "/absolute/path/to/your/local/repository"
granted_dirs = ["/absolute/path/to/shareable-notes"]
auto_answer = false
```

`work_repo` 是本人可修订的本地仓库；其远端应与空间绑定仓库一致。问答使用远端分支快照，未提交的本地资料需通过授权目录提供。只授权具体资料目录，不要加入主目录、凭据目录或整个个人代码目录。配置文件含守护进程 token，保持仅本人可读。

工具找不到时可指定完整路径：

```toml
[tools]
codex = "/absolute/path/to/codex"
# claude = "/absolute/path/to/claude"
```

模型与推理强度由拥有者在 `[models.codex]` 或 `[models.claude]` 设置，支持的值取决于本机工具。不配置时使用工具默认模型，卡片会明确标注未固定。更换模型不应扩大读取权限。

```bash
quorum run
```

终端和电脑须保持在线。先用自己创建的合成资料问答，再使用真实资料；安装或更新工具后按 [能力与限制](capabilities.md) 复测隔离。明确同意后再把本空间的 `auto_answer` 改为 `true`。

## 5. 日常使用

- `@Quorum 问题` 问自己；`@Quorum @某人 问题` 问对方。
- 想和谁聊，就拉谁建群并加机器人；同一空间的绑定可复用。机器人必须在目标群中且有权限。
- 需要本人处理的问题进待办。原话题发 `@Quorum 同意` 只允许 AI 只读作答，卡片注明本人未审阅；发 `@Quorum 婉拒 原因` 拒绝。
- 本地 AI 会话说“看看 Quorum 待办”，先看完整拟回内容，再说“发送这条”；可按登录输出把相应规则加入自己的全局工具规则。
- 带图或文件提问：先发附件，再在同一话题 @。当前话题最近最多 5 个附件、合计 20 MB；不可读时会说明。
- 只有本人明确发 `@Quorum 修订：……` 才修改工作仓库，且保持断网。修订前工作区须干净并与远端同步。

外部群中的他人提问会先转交本人；本人主动提问可以直接处理，群里的人会看到答案。授权目录和联网风险见 [安全说明](../SECURITY.md)。
