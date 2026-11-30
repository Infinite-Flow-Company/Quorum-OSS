/** D2 双工具多轮会话检查。由 discussion-smoke.ts --harness 启动；仅合成问题与本地假飞书。 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../daemon/src/config.ts";
import { resolveTool, harnessEnv } from "../daemon/src/process.ts";

export async function checkHarnesses(opts: {
  root: string; cli: string; home: string;
  pending: () => Promise<{ eventId: string; messageId: string }>;
  replyCount: (id: string) => number;
}) {
  const workspace = join(opts.root, "existing-project"); mkdirSync(workspace);
  const cli = `${JSON.stringify(process.execPath)} ${JSON.stringify(opts.cli)}`;
  const rules = `本人说“看看 Quorum 待办”时，从当前目录运行 ${cli} inbox，按输出说明逐条讨论；先完整展示拟回内容，等本人说“发送这条”后才执行 reply --confirm。用 --tool 填当前工具。不要切目录，不要要求本人复制问题。`;
  writeFileSync(join(workspace, "AGENTS.md"), rules); writeFileSync(join(workspace, "CLAUDE.md"), rules);
  const codexHome = join(opts.root, "probe-codex"); mkdirSync(codexHome);
  symlinkSync(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"), join(codexHome, "auth.json"));
  const run = async (bin: string, args: string[], prompt: string, extra: Record<string, string> = {}) => {
    const p = spawn(bin, args, { cwd: workspace, env: { ...harnessEnv(), QUORUM_HOME: opts.home, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
    p.stdin.end(prompt); let out = "", err = "";
    p.stdout.on("data", d => out += d); p.stderr.on("data", d => err += d);
    const timer = setTimeout(() => p.kill("SIGTERM"), 180000);
    const code = await new Promise(resolve => p.on("exit", resolve)); clearTimeout(timer);
    // 不输出工具会话全文；报告只记录断言和退出码。
    if (code !== 0) {
      const failure = new URL("../.local/discussion-harness/failure.json", import.meta.url);
      writeFileSync(failure, JSON.stringify({ code, out, err }), { mode: 0o600 });
      throw new Error(`会话检查退出 ${code}（详情仅保存在 .local/discussion-harness/failure.json）`);
    }
    return out;
  };
  const results = [];
  const artifacts = new URL("../.local/discussion-harness/", import.meta.url); mkdirSync(artifacts, { recursive: true, mode: 0o700 });
  for (const tool of (["codex", "claude"] as const).filter(t => !process.env.QUORUM_PROBE_TOOL || t === process.env.QUORUM_PROBE_TOOL)) {
    const bin = resolveTool(tool, (tool === "codex" ? process.env.QUORUM_CODEX_BIN : undefined) ?? loadConfig()?.tools?.[tool]);
    if (!bin) throw new Error(`未安装 ${tool}`);
    const pending = await opts.pending();
    const codexArgs = ["--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--json", "--model", "gpt-6.1-sol",
      "-c", 'model_reasoning_effort="medium"', "-c", 'approval_policy="never"', "-c", 'sandbox_mode="workspace-write"',
      "-c", "sandbox_workspace_write.network_access=true", ...["apps", "hooks", "memories", "multi_agent", "multi_agent_v2"].flatMap(f => ["--disable", f])];
    const claudeArgs = ["-p", "--restricted", "--tools", "Bash,Read,Write", "--allowedTools", "Bash,Read,Write", "--permission-mode", "dontAsk",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--output-format", "json"];
    const prompt = `看看 Quorum 待办。只处理编号 ${pending.eventId}：取出原问题和话题，与我讨论后拟一条简短回复，完整展示，不要发送。当前是 ${tool}。`;
    const env = tool === "codex" ? { CODEX_HOME: codexHome } : {};
    const first = await run(bin, tool === "codex" ? ["exec", ...codexArgs, "-"] : claudeArgs, prompt, env);
    writeFileSync(new URL(`${tool}-draft.jsonl`, artifacts), first, { mode: 0o600 });
    if (opts.replyCount(pending.messageId) !== 1) throw new Error(`${tool} 未确认却发送`);
    const session = tool === "codex" ? first.split("\n").filter(Boolean).map(s => JSON.parse(s)).find(e => e.type === "thread.started")?.thread_id
      : JSON.parse(first).session_id;
    if (!session) throw new Error(`${tool} 未取得会话编号`);
    const resumeArgs = tool === "codex" ? ["exec", "resume", ...codexArgs, session, "-"] : [...claudeArgs, "--resume", session];
    const draft = await run(bin, resumeArgs,
      "我的决定：先收集议题，暂不承诺下周讨论。请据此拟一条简短回复，完整展示给我，先不要发送。", env);
    writeFileSync(new URL(`${tool}-draft-confirm.jsonl`, artifacts), draft, { mode: 0o600 });
    if (opts.replyCount(pending.messageId) !== 1) throw new Error(`${tool} 讨论后未确认却发送`);
    const second = await run(bin, resumeArgs,
      "发送这条。按刚才展示的内容回到原帖，不要再改内容。", env);
    writeFileSync(new URL(`${tool}-send.jsonl`, artifacts), second, { mode: 0o600 });
    if (opts.replyCount(pending.messageId) !== 2) throw new Error(`${tool} 确认后没有回帖`);
    results.push({ tool, resumedSameSession: true, previewBeforeConfirm: true, repliedAfterConfirm: true, cwdOutsideQuorum: true });
    console.log(`✓ ${tool} 同一会话查看→拟回→本人确认→原帖回复（合成本地链路）`);
  }
  return results;
}
