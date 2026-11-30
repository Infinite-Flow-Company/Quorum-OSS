/** M3 的 Git 边界由守护进程掌握：模型只改文件，不拿 Git 元数据与推送凭据。 */
import { realpath } from "node:fs/promises";
import { runProcess } from "./process.ts";
import { TaskError } from "./runner.ts";
import type { RepoRef } from "../../shared/protocol.ts";

export async function reviseRepository(workRepo: string, taskId: string, signal: AbortSignal,
  edit: (repo: string, before: RepoRef, denied: string[]) => Promise<string>, sourceUrl?: string) {
  if (!workRepo) throw new TaskError("bad_config", "请先配置 work_repo。");
  const repo = await realpath(workRepo);
  const gitRaw = (args: string[], input?: string) => runProcess("git", ["-C", repo, ...args], {
    signal, input, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).then((b) => b.toString());
  const git = (args: string[], input?: string) => gitRaw(args, input).then((s) => s.trim());
  let branch: string, before: string, remote: string, denied: string[];
  try {
    if (await realpath(await git(["rev-parse", "--show-toplevel"])) !== repo)
      throw new TaskError("bad_config", "work_repo 必须指向仓库根目录。");
    if (await git(["status", "--porcelain=v1", "--untracked-files=all"])) throw new TaskError("dirty_worktree");
    branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    await git(["check-ref-format", "--branch", branch]);
    before = await git(["rev-parse", "HEAD"]);
    remote = await git(["remote", "get-url", "origin"]);
    // 不顺带推送用户原有的本地提交，不自动 pull/rebase，也不强推。
    const line = await git(["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
    if (line.split(/\s+/)[0] !== before)
      throw new TaskError("repo_failed", "当前分支与 origin 不一致；请先手动同步并推送该分支，再发起修订。");
    const ignored = await gitRaw(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
    denied = [".git", ".codex", ".claude", ".agents", ".mcp.json", ".local", ".quorum", ".githooks",
      ...ignored.split("\0").filter(Boolean).map((s) => s.replace(/\/$/, ""))];
  } catch (e) {
    if (e instanceof TaskError && ["dirty_worktree", "bad_config", "repo_failed"].includes(e.code)) throw e;
    if (signal.aborted) throw new TaskError("expired");
    throw new TaskError("repo_failed", "仓库检查失败，请确认当前分支、origin 和访问权限。");
  }
  const summary = await edit(repo, { branch, commit: before }, [...new Set(denied)]);
  try {
    if (await git(["symbolic-ref", "--quiet", "--short", "HEAD"]) !== branch ||
        await git(["rev-parse", "HEAD"]) !== before || await git(["remote", "get-url", "origin"]) !== remote)
      throw new TaskError("repo_failed", "修订期间仓库分支、提交或 origin 发生变化；已保留现场，未提交推送。");
    if (await git(["diff", "--cached", "--name-only"]))
      throw new TaskError("dirty_worktree", "修订期间暂存区发生变化；已保留现场，未提交推送。");
    if (!await git(["status", "--porcelain=v1", "--untracked-files=all"]))
      throw new TaskError("tool_failed", "没有文件改动，未创建提交或推送。");
    await git(["add", "--all"]);
    if (sourceUrl) {
      const diff = await git(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--unified=0"]);
      if (!diff.split("\n").some((line) => line.startsWith("+") && !line.startsWith("+++") && line.includes(sourceUrl)))
        throw new TaskError("tool_failed", "本次改动未写入来源帖子链接；未提交推送，修改与暂存现场已保留。");
    }
    await git(["commit", "-F", "-"], `Quorum 修订 ${taskId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80)}\n`);
  } catch (e) {
    if (signal.aborted) throw new TaskError("expired");
    if (e instanceof TaskError && e.message !== e.code) throw e;
    throw new TaskError("tool_failed", "提交未完成；修改与暂存现场已保留，未自动重试。");
  }
  const commit = await git(["rev-parse", "HEAD"]);
  try {
    await git(["push", "origin", `HEAD:refs/heads/${branch}`]);
    const line = await git(["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
    if (line.split(/\s+/)[0] !== commit) throw new Error("remote mismatch");
  } catch {
    throw new TaskError("push_failed", `本地提交 ${commit} 的远端确认未完成；未自动重试，请检查后手动处理。`);
  }
  return { text: summary, repo_ref: { branch, commit } };
}
