/** 只读任务：独立 bare 副本 fetch → 单个提交的文件快照，无 .git 与 harness 配置。 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, lstat, readdir, copyFile, rm, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import type { SpaceSettings } from "./config.ts";
import { quorumHome } from "./config.ts";
import { runProcess } from "./process.ts";
import { TaskError } from "./runner.ts";

// 资料不自带可执行的 hooks、MCP、harness 配置；规则 AGENTS.md / CLAUDE.md 保留。
const OMIT = new Set([".git", ".codex", ".claude", ".agents", ".mcp.json", ".quorum"]);

export async function prepareWorkspace(spaceId: string, settings: SpaceSettings, branch: string, signal: AbortSignal) {
  if (!settings.work_repo) throw new TaskError("bad_config", "请先配置该空间的 work_repo。");
  const root = await mkdtemp(join(tmpdir(), "quorum-read-"));
  const repo = join(root, "ws", "repo"), granted = join(root, "ws", "granted");
  const git = (args: string[], cwd?: string) => runProcess("git", args, {
    cwd, signal, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBytes: 128 * 1024 * 1024,
  });
  try {
    await git(["check-ref-format", "--branch", branch]);
    const source = await realpath(settings.work_repo);
    const remote = (await git(["-C", source, "remote", "get-url", "origin"])).toString().trim();
    if (!remote || remote.startsWith("-")) throw new Error("invalid remote");
    const mirror = join(quorumHome(), "mirrors", createHash("sha256").update(spaceId).digest("hex"));
    await mkdir(join(quorumHome(), "mirrors"), { recursive: true, mode: 0o700 });
    if (!existsSync(mirror)) await git(["clone", "--bare", "--no-local", "--", remote, mirror]);
    await git(["--git-dir", mirror, "remote", "set-url", "origin", remote]);
    await git(["--git-dir", mirror, "fetch", "--prune", "origin", "+refs/heads/*:refs/heads/*"]);
    const commit = (await git(["--git-dir", mirror, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`])).toString().trim();
    await mkdir(repo, { recursive: true, mode: 0o700 });
    await mkdir(granted, { recursive: true, mode: 0o700 });
    const archive = await git(["--git-dir", mirror, "archive", "--format=tar", commit]);
    await runProcess("/usr/bin/tar", ["-xf", "-", "-C", repo], { signal, input: archive });

    async function strip(dir: string): Promise<void> {
      for (const name of await readdir(dir)) {
        signal.throwIfAborted();
        const path = join(dir, name), stat = await lstat(path);
        if (OMIT.has(name) || stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile()))
          await rm(path, { force: true, recursive: true });
        else if (stat.isDirectory()) await strip(path);
      }
    }
    await strip(repo);
    let bytes = 0, files = 0;
    async function copy(src: string, dest: string): Promise<void> {
      signal.throwIfAborted();
      const stat = await lstat(src);
      if (stat.isSymbolicLink()) return;
      if (stat.isDirectory()) {
        await mkdir(dest, { recursive: true, mode: 0o700 });
        for (const name of await readdir(src)) if (!OMIT.has(name)) await copy(join(src, name), join(dest, name));
      } else if (stat.isFile()) {
        // 导出 ZIP 不作为可读资料复制；保留原目录中的文档和图片，避免重复素材占满快照。
        if (/\.zip$/i.test(src)) return;
        bytes += stat.size; files++;
        if (files > 10000 || bytes > 256 * 1024 * 1024) throw new TaskError("bad_config", "授权资料超过 10000 文件或 256 MiB，请缩小授权目录。");
        await copyFile(src, dest);
      }
    }
    for (const [i, src] of settings.granted_dirs.entries()) {
      if (!(await lstat(src)).isDirectory()) throw new TaskError("bad_config", "granted_dirs 必须配置真实目录。");
      await copy(await realpath(src), join(granted, `${i + 1}-${basename(src)}`));
    }
    return { root, repo, granted, repoRef: { branch, commit }, cleanup: () => rm(root, { recursive: true, force: true }) };
  } catch (e) {
    await rm(root, { recursive: true, force: true });
    if (signal.aborted) throw new TaskError("expired");
    if (e instanceof TaskError && e.code === "bad_config") throw e;
    throw new TaskError("repo_failed", "拉取分支或准备资料失败，请检查仓库访问和授权目录配置。");
  }
}
