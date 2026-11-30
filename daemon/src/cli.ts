#!/usr/bin/env node
/**
 * quorum 守护进程命令行。
 *   quorum login --space <空间ID> [--server https://<域名>] [--tool claude|codex]
 *   quorum run      默认只读，本人修订可写；quorum run --echo 仅做 M1 链路检查
 */
import { createInterface } from "node:readline/promises";
import { inboxCommand } from "./inbox.ts";
import { randomBytes, createHash } from "node:crypto";
import { watchFile } from "node:fs";
import { parseArgs } from "node:util";
import { configPath, loadConfig, saveConfig, type Config } from "./config.ts";
import { SpaceConnection } from "./connection.ts";
import { EchoExecutor, Runner } from "./runner.ts";
import { AgentExecutor } from "./adapters.ts";
import { resolveTool, toolMissingHint } from "./process.ts";
import type { PairingRequest } from "../../shared/protocol.ts";
import { modelLabel } from "../../shared/messages.ts";

export const DAEMON_VERSION = "0.8-k1";

const log = (s: string) => console.log(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${s}`);

// 去掉易混的 0/O、1/I
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function pairingCode(len = 8): string {
  const bytes = randomBytes(len);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

async function login(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { space: { type: "string" }, server: { type: "string" }, tool: { type: "string" } },
  });
  const existing = loadConfig();
  const server = (values.server ?? existing?.server ?? "").replace(/\/+$/, "");
  const spaceId = values.space;
  if (!spaceId) throw new Error("请用 --space 指定空间 ID（由空间管理员提供）");
  if (!/^https?:\/\//.test(server)) throw new Error("请用 --server 指定路由服务地址，例如 --server https://quorum.example.com");
  const tool = values.tool ?? existing?.default_tool ?? "claude";
  if (tool !== "claude" && tool !== "codex") throw new Error("--tool 只能是 claude 或 codex");

  const cfg: Config = existing ?? { server, token: "", default_tool: tool, spaces: {} };
  cfg.server = server;
  cfg.default_tool = tool;
  if (!cfg.token) cfg.token = randomBytes(32).toString("base64url");
  if (!cfg.spaces[spaceId] && process.stdin.isTTY && process.stdout.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question("小问题要不要让 AI 直接回答？会使用你的模型额度；需要本人参与的问题进待办。[y/N] ");
      cfg.spaces[spaceId] = { work_repo: "", granted_dirs: [], auto_answer: /^(y|yes|是|要)$/i.test(answer.trim()) };
    } finally { rl.close(); }
  }
  if (!cfg.spaces[spaceId]) console.log("小问题要不要让 AI 直接回答？当前非交互接入，未回答，默认否；本人同意后可在本空间配置中设 auto_answer = true。");
  cfg.spaces[spaceId] ??= { work_repo: "", granted_dirs: [], auto_answer: false };

  const code = pairingCode();
  const body: PairingRequest = { code, token_hash: tokenHash(cfg.token) };
  const r = await fetch(`${server}/spaces/${encodeURIComponent(spaceId)}/pairing`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`登记配对码失败：HTTP ${r.status} ${await r.text().catch(() => "")}`);
  saveConfig(cfg);

  console.log(`\n配对码：${code}（10 分钟内有效）\n`);
  console.log(`请在群里发：@Quorum 绑定 ${code}`);
  console.log("授权目录只放愿意给公司内同事看的资料；更私密的资料在本人会话里决定是否发送。");
  console.log(`然后运行：quorum run`);
  console.log("可加进全局 AGENTS.md / CLAUDE.md 的一行规则：本人说‘看看 Quorum 待办’时，从当前目录运行 quorum inbox，按输出说明逐条讨论；先完整展示拟回内容，等本人说‘发送这条’才执行 quorum reply <编号> --file <内容文件> --confirm（--tool 填当前工具 codex 或 claude），附件需先预览并列出名称、大小，确认后不得更改文件；话题有新消息先重新确认。");
  console.log(`\n配置文件：${configPath()}（可在里面设置 work_repo、granted_dirs、auto_answer）`);
}

async function run(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { echo: { type: "boolean", default: false } } });
  let cfg = loadConfig();
  if (!cfg || !cfg.token) throw new Error("还没有登录，先运行 quorum login --space <空间ID> --server <地址>");
  const ids = Object.keys(cfg.spaces);
  if (!ids.length) throw new Error("配置里没有空间，先运行 quorum login --space <空间ID>");

  // 启动时就检查工具在不在，免得每个问题都在群里回“执行失败”
  if (!values.echo) {
    const bin = resolveTool(cfg.default_tool, cfg.tools?.[cfg.default_tool]);
    if (!bin) throw new Error(toolMissingHint(cfg.default_tool, configPath()));
    log(`使用 ${cfg.default_tool}：${bin}`);
    log(modelLabel(cfg.models?.[cfg.default_tool]?.model, cfg.models?.[cfg.default_tool]?.effort));
    log(`只读联网：${cfg.network===false?'关闭':'开启'}；修订始终断网`);
  }

  const runner = new Runner(values.echo ? new EchoExecutor(() => cfg!.default_tool) : new AgentExecutor(() => cfg!), { log });
  const conns = new Map<string, SpaceConnection>();
  for (const id of ids) {
    const conn: SpaceConnection = new SpaceConnection({
      server: cfg.server,
      spaceId: id,
      token: cfg.token,
      hello: () => ({
        type: "hello",
        tool: cfg!.default_tool,
        auto_answer: cfg!.spaces[id]?.auto_answer ?? false,
        daemon_version: DAEMON_VERSION,
        triage: true,
        approval: true,
        inbound: process.platform === "darwin" && !values.echo,
      }),
      onTask: (task) => runner.enqueue(id, task, (m) => conn.send(m)),
      log,
    });
    conns.set(id, conn);
    conn.start();
  }

  // 配置变更：重读并重发 hello（新增空间需重启）
  watchFile(configPath(), { interval: 3000 }, () => {
    try {
      const next = loadConfig();
      if (!next) return;
      cfg = next;
      for (const c of conns.values()) c.sendHello();
      log("配置已重新加载");
      log(`只读联网：${cfg.network===false?'关闭':'开启'}；修订始终断网`);
      log(modelLabel(cfg.models?.[cfg.default_tool]?.model, cfg.models?.[cfg.default_tool]?.effort));
    } catch (e) {
      log(`配置有误，未重新加载：${(e as Error).message}`);
    }
  });

  log(`Quorum 守护进程 ${DAEMON_VERSION} 已启动，空间：${ids.join("、")}；默认工具 ${cfg.default_tool}（${values.echo ? "M1：只回收到" : "M3：默认只读，本人修订可写"}）`);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const c of conns.values()) c.stop();
    void runner.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "inbox" || cmd === "reply" || cmd === "decline") return inboxCommand(cmd, rest);
  if (cmd === "login") return login(rest);
  if (cmd === "run" || cmd === undefined) return run(rest);
  console.log("用法：\n  quorum login --space <空间ID> --server https://<域名> [--tool claude|codex]\n  quorum run\n  quorum inbox [编号] [--space 空间]\n  quorum reply <编号> --file <文件> [--attach <附件，可重复>] [--confirm] [--tool codex|claude]\n  quorum decline <编号> <原因> [--confirm]");
  process.exitCode = cmd === "help" || cmd === "--help" ? 0 : 1;
}

if (import.meta.main) {
  main().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
