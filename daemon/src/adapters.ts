import { receiveInbound } from "./inbound.ts";
/** M2 只读快照；M3 本人修订。模型不接管 Git 提交和推送。 */
import { mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildAgentPrompt, type Tool } from "../../shared/messages.ts";
import type { TaskMsg } from "../../shared/protocol.ts";
import type { Config } from "./config.ts";
import { TaskError, type Executor, type ExecContext, type ExecResult } from "./runner.ts";
import { runProcess, harnessEnv, resolveTool } from "./process.ts";
import { prepareWorkspace } from "./workspace.ts";
import { reviseRepository } from "./revise.ts";

export const networkForTask=(cfg:Pick<Config,'network'>,mode:TaskMsg['mode'])=>mode==='read'&&cfg.network!==false;

export function codexArgs(granted: string, network=false): string[] {
  return ["exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check", "--json",
    "-c", 'approval_policy="never"', "-c", 'default_permissions="quorum-read"',
    "-c", 'permissions.quorum-read.filesystem={":minimal"="read",":workspace_roots"="read",' + JSON.stringify(granted) + '="read"}',
    "-c", `permissions.quorum-read.network.enabled=${network}`, "-c", `web_search="${network?'live':'disabled'}"`,
    "-c", `features.network_proxy=${network}`,
    ...(network ? ["-c",'permissions.quorum-read.network.domains={"*"="allow"}',"-c",'permissions.quorum-read.network.allow_local_binding=false',"-c",'permissions.quorum-read.network.dangerously_allow_all_unix_sockets=false'] : []),
    "-c", 'shell_environment_policy.inherit="none"',
    "-c", 'shell_environment_policy.set={PATH="/usr/bin:/bin:/usr/sbin:/sbin"}',
    ...["apps", "hooks", "memories", "multi_agent", "multi_agent_v2"].flatMap((f) => ["--disable", f])];
}

export function claudeArgs(granted: string, rulesFile: string, network=false): string[] {
  return ["-p", "--add-dir", granted, "--restricted", "--tools", network?"Read,Glob,Grep,WebSearch,WebFetch":"Read,Glob,Grep",
    ...(network?["--allowedTools","WebSearch,WebFetch(domain:*)"]:[]),
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--permission-mode", "dontAsk",
    "--disable-slash-commands", "--no-session-persistence", "--output-format", "json",
    "--append-system-prompt-file", rulesFile];
}

export function codexReviseArgs(repo: string, denied: string[]): string[] {
  const filesystem: Record<string, string> = { ":minimal": "read", ":workspace_roots": "write" };
  for (const path of denied) filesystem[join(repo, path)] = "deny";
  return [...codexArgs(repo), "-c", 'project_doc_max_bytes=0', "-c",
    'permissions.quorum-read.filesystem={' + Object.entries(filesystem).map(([k,v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(",") + '}'];
}

export function claudeReviseArgs(rulesFile: string, settingsFile: string): string[] {
  return ["-p", "--restricted", "--tools", "Read,Glob,Grep,Edit,Write", "--allowedTools", "Read,Glob,Grep,Edit,Write",
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--permission-mode", "dontAsk",
    "--settings", settingsFile, "--disable-slash-commands", "--no-session-persistence", "--output-format", "json",
    "--append-system-prompt-file", rulesFile];
}

export function reviseDenySettings(repo: string, denied: string[]) {
  return { permissions: { deny: denied.flatMap((path) => ["Read", "Edit"].flatMap((name) => {
    const absolute = "/" + join(repo, path);
    return [`${name}(${absolute})`, `${name}(${absolute}/**)`];
  })) } };
}

/** 守护进程侧先截断：WebSocket 单条消息有 1 MiB 上限；服务器还会按 8000 字再截一次并注明 */
export const MAX_ANSWER_CHARS = 12000;
export const clipAnswer = (s: string) => (s.length <= MAX_ANSWER_CHARS ? s : s.slice(0, MAX_ANSWER_CHARS));

export function checkPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") throw new TaskError("bad_config", "请在 WSL2 中运行守护进程。");
  if (platform !== "darwin" && platform !== "linux") throw new TaskError("bad_config", "当前仅支持 macOS 或 Linux（Windows 请使用 WSL2）。");
}

/** Linux bubblewrap 会为缺失目录误建文件挂载点；保留 deny，只临时补齐空目录。 */
export async function withCodexProtectedDirs<T>(repo: string, run: () => Promise<T>, platform: NodeJS.Platform = process.platform): Promise<T> {
  if (platform !== "linux") return run();
  const created: string[] = [];
  try {
    for (const name of [".codex", ".claude", ".agents", ".local", ".quorum", ".githooks"]) {
      const path = join(repo, name);
      try { await mkdir(path, { mode: 0o700 }); created.push(path); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
    return await run();
  } finally {
    for (const path of created.reverse()) {
      // 只删除本轮创建且仍为空的目录，保留既有目录或并发写入的内容。
      try { await rmdir(path); }
      catch (e) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e; }
    }
  }
}

export function modelArgs(tool: Tool, selection?: { model: string; effort?: string }): string[] {
  if (!selection) return [];
  return ["--model", selection.model, ...(selection.effort
    ? tool === "codex" ? ["-c", `model_reasoning_effort=${JSON.stringify(selection.effort)}`] : ["--effort", selection.effort]
    : [])];
}

export function parseAnswer(tool: Tool, raw: string): string {
  try {
    if (tool === "claude") {
      const result = JSON.parse(raw);
      if (!result.is_error && result.type === "result" && typeof result.result === "string" && result.result.trim())
        return result.result.trim();
    } else {
      const events = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      if (!events.some((e) => e.type === "turn.completed") || events.some((e) => e.type === "error" || e.type === "turn.failed"))
        throw new Error("incomplete");
      const messages = events.filter((e) => e.type === "item.completed" && e.item?.type === "agent_message");
      const text = messages.at(-1)?.item.text;
      if (typeof text === "string" && text.trim()) return text.trim();
    }
  } catch {}
  throw new TaskError("tool_failed");
}

async function optionalRules(path: string): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    if (Buffer.byteLength(text) > 64 * 1024) throw new TaskError("bad_config", "规则文件超过 64 KiB，请精简后重试。");
    return `\n规则来源：${path}\n${text}\n`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

export class AgentExecutor implements Executor {
  private config: () => Config;
  constructor(config: () => Config) { this.config = config; }

  async run(task: TaskMsg, ctx: ExecContext): Promise<ExecResult> {
    checkPlatform();
    const cfg = this.config(), settings = cfg.spaces[ctx.spaceId], tool = cfg.default_tool;
    const selection = cfg.models?.[tool];
    if (!settings) throw new TaskError("bad_config");
    const bin = resolveTool(tool, cfg.tools?.[tool]);
    if (!bin) throw new TaskError("bad_config", `找不到 ${tool} 命令，请在守护进程配置的 [tools] 里填完整路径。`);
    if (task.mode === "revise") {
      const revised = await reviseRepository(settings.work_repo, task.task_id, ctx.signal, async (repo, before, denied) => {
        if (!task.thread_url) throw new TaskError("tool_failed", "没有取得来源帖子链接，未开始修订；请检查飞书回调服务。");
        const root = await mkdtemp(join(tmpdir(), "quorum-revise-"));
        try { return await invokeHarness(task, ctx, cfg, bin, { root, repo, granted: "", repoRef: before }, denied); }
        finally { await rm(root, { recursive: true, force: true }); }
      }, task.thread_url);
      return { tool, ...selection, ...revised, networked:false, text: clipAnswer(revised.text) };
    }
    const ws = await prepareWorkspace(ctx.spaceId, settings, task.branch ?? "main", ctx.signal);
    try {
      const note = task.inbound ? await receiveInbound(cfg,ctx.spaceId,task.task_id,join(ws.granted,'attachments'),ctx.signal) : '';
      const text = await invokeHarness({...task, question:task.question+note}, ctx, cfg, bin, ws);
      return { tool, ...selection, networked:networkForTask(cfg,task.mode), text: clipAnswer(text), repo_ref: ws.repoRef };
    } finally { await ws.cleanup(); }
  }
}

// 兼容已有 M2 实测脚本；新守护进程使用 AgentExecutor。
export { AgentExecutor as ReadExecutor };

async function invokeHarness(task: TaskMsg, ctx: ExecContext, cfg: Config, bin: string,
  ws: { root: string; repo: string; granted: string; repoRef: { branch: string; commit: string } }, denied: string[] = []): Promise<string> {
const tool = cfg.default_tool, revise = task.mode === "revise",network=networkForTask(cfg,task.mode);
const codexHome = join(ws.root, "codex");
const actualCodexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
const globalPath = tool === "codex" ? join(actualCodexHome, "AGENTS.md") : join(homedir(), ".claude", "CLAUDE.md");
const personal = await optionalRules(globalPath);
const prompt = buildAgentPrompt({
  mode: task.mode, memberName: task.member_name, askerName: task.asker_name, question: task.question,
  thread: task.thread, threadUrl: task.thread_url, triage: task.triage, approved: task.approved,network,
  workdirNote: revise
    ? `修订仓库：${ws.repo}（当前分支 ${ws.repoRef.branch}@${ws.repoRef.commit}）。只在本仓库修改与要求相关的文件，不能联网。Git 元数据、忽略文件和工具配置不可访问。提交与推送由守护进程完成；不要运行 Git、不要声称已提交推送，只概括文件改动。`
    : `仓库：${ws.repo}（${ws.repoRef.branch}@${ws.repoRef.commit}，只有该提交的文件，无 Git 历史）。\n授权资料快照：${ws.granted}。只读、${network?'可联网读取公开网页，不能访问本机或内网服务':'不能联网'}。`,
});
const env = harnessEnv();
let args: string[], input = prompt;
if (tool === "codex") {
  // 独立 CODEX_HOME 不带入用户 MCP、hooks、缓存会话或个人配置；只复用现有登录。
  await mkdir(codexHome, { mode: 0o700 });
  await symlink(join(actualCodexHome, "auth.json"), join(codexHome, "auth.json"));
  env.CODEX_HOME = codexHome;
  args = revise ? codexReviseArgs(ws.repo, denied) : codexArgs(ws.granted,network);
  const rules = personal + (revise ? await optionalRules(join(ws.repo, "AGENTS.md")) + await optionalRules(join(ws.repo, "CLAUDE.md")) : "");
  input = rules ? `## 本人和仓库规则\n${rules}\n${prompt}` : prompt;
} else {
  const rules = personal + await optionalRules(join(ws.repo, "AGENTS.md")) + await optionalRules(join(ws.repo, "CLAUDE.md"));
  const rulesFile = join(ws.root, "rules.txt");
  await writeFile(rulesFile, rules || "遵守本次只读任务的资料与工具边界。", { mode: 0o600 });
  if (revise) {
    const settingsFile = join(ws.root, "settings.json");
      await writeFile(settingsFile, JSON.stringify(reviseDenySettings(ws.repo, denied)), { mode: 0o600 });
    args = claudeReviseArgs(rulesFile, settingsFile);
  } else args = claudeArgs(ws.granted, rulesFile,network);
}
args.push(...modelArgs(tool, cfg.models?.[tool]));
const invoke = async () => parseAnswer(tool, (await runProcess(bin, args, { cwd: ws.repo, env, input, signal: ctx.signal })).toString());
return tool === "codex" && revise ? withCodexProtectedDirs(ws.repo, invoke) : invoke();
}
