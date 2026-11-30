# 能力与限制

本开源首版来自 v0.8 内部实现。以下是历史实测范围，不代表每台电脑和后续工具版本都通过。

| 组合 | 验证情况 |
|---|---|
| macOS + Codex | 真实飞书问答、跨成员、修订、待办、附件链路曾通过；v0.8 公网页面读取与越界文件/本机服务隔离已实测 |
| macOS + Claude Code | 断网只读与修订、PNG/JPEG/文字 PDF 曾通过；v0.8 联网隔离尚未完成验证 |
| WSL2 + Codex | 一台开发机上的读取、修订及合成飞书问答曾通过；v0.8 联网未验证 |
| WSL2 + Claude Code | 未完成验证 |
| 原生 Windows / Slack | 不支持 / 尚未实现 |

曾验证的工具包括 Codex CLI 0.167.0 系列、Claude Code 2.1.295。适配器依赖其权限参数；版本不兼容时可能失败，不要通过解除沙箱、开放主目录或启用全部工具来“修好”。

Codex 内置网页工具曾实际读取公开网页；同机命令行公网请求出现过代理 403。能联网不等于每个网页都能读；微信等受限页面可转成 PDF/截图提供。附件目前针对 PNG、JPEG、文字型 PDF，扫描件、加密 PDF 不保证可读。

## 在自己电脑上检查

```bash
# 基本测试不调用模型
npm test
npm run typecheck
npm run smoke:discussion

# 以下调用真实工具，会使用本人模型额度；只用合成资料，不连飞书
python3 scripts/probe-platform.py --tool codex --json .local/platform.json
node scripts/runtime-probe-network.ts --tool codex --json .local/network.json
```

使用 Claude Code 时替换工具名。**联网探针目前主要覆盖 macOS，不能代替 WSL2 的对应隔离实测。** 部分早期探针对断网能力作断言，以当前生产参数和具体结果为准。只安装一种工具时按 `--tool` 选择，不需要为了测试另一工具登录账号。

测试未覆盖所有沙箱逃逸、恶意附件、网络环境或提示词攻击。不把有限检查写成系统绝对安全。自动回答启用前，先使用合成资料核对自己实际的工具、版本和运行环境。
