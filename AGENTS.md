# 协作说明

Quorum 是飞书机器人、Cloudflare 路由服务和本地守护进程组成的小团队自部署项目。开始修改前阅读 README、docs/architecture.md、docs/capabilities.md 和 SECURITY.md。

- 从完整使用闭环出发，只做有明确收益的最小改动。新增功能先说明真实场景。
- 默认只读；只有本人明确要求修订才写绑定仓库，修订不联网。不要为修复工具兼容问题扩大资料或命令权限。
- 完整预览后确认回帖，与允许 AI 自行回答是不同授权，不得混淆。
- 不提交真实凭据、生产密文、个人配置、聊天记录或他人资料。新克隆可运行 `git config --local core.hooksPath .githooks` 启用已知凭据检查。
- 修改代码运行 `npm test`、`npm run typecheck`，涉及路由/协议时运行 `npm run smoke:discussion`。模型探针会消费额度，只在需要验证实际工具时使用，注明工具和平台范围。
- 文档中文、标识符英文；文档写当前结论，测试与发布状态如实区分。
