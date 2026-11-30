# Quorum（合议）

Bring each teammate's local coding agent into Feishu discussions.

把团队成员各自的本地 Agent 带进飞书讨论：人和人照常聊天，需要时 `@Quorum @某人`，让对方的 Agent 带着授权资料作答。模型运行在资料拥有者的电脑上，使用其自己的工具账号和额度。

**状态：早期、自部署项目。** 已在小团队中跑通真实飞书链路；仍依赖特定工具版本与本地权限能力，尚未经过独立安全审计。当前实现飞书，Slack 尚未实现。

## 能做什么

- `@Quorum @某人 问题`：问对方的 Agent；只 `@Quorum 问题` 问自己的。
- 能直接答的问题自动回答，需要本人决定的转进待办；离线时也保留待办。
- 拥有者可在原话题发 `@Quorum 同意` 让 AI 回答，或 `@Quorum 婉拒 原因`；“同意”不代表本人审阅了答案。
- 在平时的本地 AI 会话里处理待办，完整预览后确认回帖，可附图片或文件。
- 读取同一话题的图片和文件；失败或不支持时明确说明。
- 本人明确发 `修订` 时，才允许修改绑定的工作仓库并提交推送。
- 一个空间服务多个群；外部群里的他人提问转交拥有者决定。

## 怎么运行

```text
飞书群 → Cloudflare Worker / Durable Object → 本人电脑上的守护进程
                                                 ↓
                                        Codex CLI / Claude Code
```

需要 Node.js **22.18+**、Git、一个已安装并登录的本地工具，以及管理员配置好的飞书企业自建应用和 Cloudflare Worker。

```bash
git clone https://github.com/Infinite-Flow-Company/Quorum-OSS.git
cd Quorum-OSS
npm ci
npm link
quorum login --space team --server https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev --tool codex
```

在飞书群绑定显示的配对码，再配置 `~/.quorum/config.toml` 的 `work_repo`、`granted_dirs`，运行 `quorum run`。**首次自部署还需要管理员步骤**，见 [接入与自部署](docs/getting-started.md)。本仓库不提供可直接加入的公共机器人或托管服务。

## 资料和权限

- 默认只读：仅把所选仓库分支的副本、拥有者授权目录快照及当前话题附件交给工具。
- 授权目录只放愿意向公司内同事共享的资料。只读不会阻止 AI 把资料内容回答到群里。
- 只读回答默认可联网，拥有者可用顶层 `network = false` 关闭；修订始终不联网。
- 卡片“已联网”表示该次调用**允许联网**，不代表一定访问过网页。
- Codex 使用原生文件沙箱及网络代理限制本机/私网访问。网页或消息中的恶意内容仍可能诱导泄露已授权资料；提示词不是技术上的防外传保证。
- 路由服务在处理时会接触消息及文件；附件不作为长期文件库保存，飞书仍会保存已发送的消息和附件。

兼容范围和未验证项见 [能力与限制](docs/capabilities.md)。在自己的电脑验证权限边界后再授权真实资料。

## 开发

```bash
npm ci
npm test
npm run typecheck
npm run smoke:discussion
```

前三项不调用模型，最后一项使用本地 workerd 和合成飞书服务。带 `:harness` 的检查和 `probe` 脚本会调用真实本地工具、消耗模型额度，按需运行。没有付费账号也能运行基本测试。

文档：[自部署](docs/getting-started.md) · [架构](docs/architecture.md) · [限制](docs/capabilities.md) · [贡献](CONTRIBUTING.md) · [安全](SECURITY.md)

## 许可证

[MIT](LICENSE)。Codex、Claude Code、飞书和 Cloudflare 等第三方产品由其各自条款约束；本项目不分发这些产品或账号凭据。
