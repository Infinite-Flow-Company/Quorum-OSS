import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseAnswer, checkPlatform, withCodexProtectedDirs, modelArgs, codexArgs,claudeArgs,codexReviseArgs,claudeReviseArgs,networkForTask } from "./adapters.ts";
import { prepareWorkspace } from "./workspace.ts";
import { runProcess } from "./process.ts";

test("平台：macOS 和 Linux 可执行；原生 Windows 提示 WSL2", () => {
  assert.doesNotThrow(() => checkPlatform("darwin"));
  assert.doesNotThrow(() => checkPlatform("linux"));
  assert.throws(() => checkPlatform("win32"), /WSL2/);
  assert.throws(() => checkPlatform("freebsd"), /仅支持/);
});

test('联网由拥有者设置，默认只读可联网；修订始终断网且不开放网页工具',()=>{
 assert.equal(networkForTask({},'read'),true);assert.equal(networkForTask({network:false},'read'),false);assert.equal(networkForTask({network:true},'revise'),false);
 const on=codexArgs('/granted',true),off=codexArgs('/granted',false),revise=codexReviseArgs('/repo',[]);
 assert.ok(on.includes('permissions.quorum-read.network.enabled=true'));assert.ok(on.includes('features.network_proxy=true'));assert.ok(on.includes('permissions.quorum-read.network.allow_local_binding=false'));
 for(const args of [off,revise]){assert.ok(args.includes('permissions.quorum-read.network.enabled=false'));assert.ok(args.includes('web_search="disabled"'));assert.ok(args.includes('features.network_proxy=false'));}
 assert.ok(claudeArgs('/granted','/rules',true).includes('Read,Glob,Grep,WebSearch,WebFetch'));
 for(const args of [claudeArgs('/granted','/rules',false),claudeReviseArgs('/rules','/settings')])assert.ok(!args.some(x=>x.includes('WebFetch')||x.includes('WebSearch')));
});

test("Linux 修订补齐保护目录，成功和失败均清理空目录，保留已有或并发写入的内容", async () => {
  const repo = await mkdtemp(join(tmpdir(), "quorum-protected-dirs-"));
  try {
    await mkdir(join(repo, ".codex"));
    await writeFile(join(repo, ".codex", "existing"), "keep");
    assert.equal(await withCodexProtectedDirs(repo, async () => {
      for (const name of [".claude", ".agents", ".local", ".quorum", ".githooks"]) assert.ok(existsSync(join(repo, name)));
      return "done";
    }, "linux"), "done");
    assert.equal(await readFile(join(repo, ".codex", "existing"), "utf8"), "keep");
    assert.equal(existsSync(join(repo, ".agents")), false);
    await assert.rejects(withCodexProtectedDirs(repo, async () => {
      await writeFile(join(repo, ".agents", "concurrent"), "preserve");
      throw new Error("tool failure");
    }, "linux"), /tool failure/);
    assert.equal(existsSync(join(repo, ".claude")), false);
    assert.equal(await readFile(join(repo, ".agents", "concurrent"), "utf8"), "preserve");
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test("拥有者模型设置：显式传给 CLI，不改变权限参数", () => {
  assert.deepEqual(modelArgs("codex", { model: "owner-model", effort: "medium" }),
    ["--model", "owner-model", "-c", 'model_reasoning_effort="medium"']);
  assert.deepEqual(modelArgs("claude", { model: "owner-model", effort: "high" }),
    ["--model", "owner-model", "--effort", "high"]);
  assert.deepEqual(modelArgs("codex"), []);
});

test("快照只包含所选远端分支和授权普通文件，不使用真实工作区改动", async () => {
  const root = await mkdtemp(join(tmpdir(), "quorum-snapshot-test-"));
  const previousHome = process.env.QUORUM_HOME;
  process.env.QUORUM_HOME = join(root, "home");
  const source = join(root, "source"), remote = join(root, "remote.git"), notes = join(root, "notes");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: source, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  try {
    await mkdir(source); await mkdir(notes);
    git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
    await writeFile(join(source, "document.md"), "main version");
    await mkdir(join(source, ".codex"));
    await writeFile(join(source, ".codex", "config.toml"), "malicious config");
    await writeFile(join(source, "AGENTS.md"), "repo rule");
    git("add", "."); git("commit", "-m", "main");
    const main = git("rev-parse", "HEAD");
    git("checkout", "-b", "feature");
    await writeFile(join(source, "document.md"), "feature version");
    await writeFile(join(source, "feature-only"), "feature");
    git("add", "."); git("commit", "-m", "feature"); git("checkout", "main");
    git("clone", "--bare", source, remote); git("remote", "add", "origin", remote);
    await writeFile(join(source, "document.md"), "uncommitted private data");
    await writeFile(join(notes, "note"), "exclusive note");
    await symlink(join(source, "document.md"), join(notes, "escape"));
    const settings = { work_repo: source, granted_dirs: [notes], auto_answer: true };
    const signal = new AbortController().signal;
    const ws = await prepareWorkspace("../../space", settings, "main", signal);
    try {
      assert.equal(ws.repoRef.commit, main);
      assert.equal(await readFile(join(ws.repo, "document.md"), "utf8"), "main version");
      assert.equal(existsSync(join(ws.repo, "feature-only")), false);
      for (const name of [".git", ".codex"]) assert.equal(existsSync(join(ws.repo, name)), false);
      assert.equal(await readFile(join(ws.repo, "AGENTS.md"), "utf8"), "repo rule");
      assert.equal(await readFile(join(ws.granted, "1-notes/note"), "utf8"), "exclusive note");
      assert.equal(existsSync(join(ws.granted, "1-notes/escape")), false);
    } finally { await ws.cleanup(); }
    assert.equal(existsSync(ws.root), false);
    const feature = await prepareWorkspace("../../space", settings, "feature", signal);
    try { assert.equal(await readFile(join(feature.repo, "document.md"), "utf8"), "feature version"); }
    finally { await feature.cleanup(); }
    await assert.rejects(prepareWorkspace("s", settings, "missing", signal), { code: "repo_failed" });
    assert.equal(await readFile(join(source, "document.md"), "utf8"), "uncommitted private data");
    assert.equal((await readdir(join(root, "home", "mirrors"))).length, 2);
  } finally {
    if (previousHome === undefined) delete process.env.QUORUM_HOME; else process.env.QUORUM_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("适配器只返回完整成功调用的最终正文，错误不泄露工具原文", () => {
  assert.equal(parseAnswer("codex", [
    { type: "item.completed", item: { type: "agent_message", text: "working" } },
    { type: "item.completed", item: { type: "agent_message", text: "answer" } }, { type: "turn.completed" },
  ].map((x) => JSON.stringify(x)).join("\n")), "answer");
  assert.throws(() => parseAnswer("codex", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "partial" } })), { code: "tool_failed" });
  assert.throws(() => parseAnswer("claude", JSON.stringify({ type: "result", is_error: true, result: "private error" })), (e: unknown) =>
    e instanceof Error && e.message === "tool_failed");
  assert.equal(parseAnswer("claude", JSON.stringify({ type: "result", is_error: false, result: "answer" })), "answer");
});

test("取消会结束子进程组；超量输出会失败，不继续积累内存", async () => {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 100);
  try {
    await assert.rejects(runProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], { signal: ac.signal }), { code: "expired" });
  } finally { clearTimeout(timer); }
  await assert.rejects(runProcess(process.execPath, ["-e", "process.stdout.write('x'.repeat(10000))"], {
    signal: new AbortController().signal, maxBytes: 10,
  }), { code: "tool_failed" });
});

test("找工具：配置的完整路径优先；否则查 PATH；找不到给 undefined", async () => {
  const { resolveTool } = await import("./process.ts");
  const dir = await mkdtemp(join(tmpdir(), "quorum-bin-"));
  try {
    const bin = join(dir, "codex");
    await writeFile(bin, "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(dir, "plain"), "x", { mode: 0o644 });
    assert.equal(resolveTool("codex", undefined, `/nonexistent:${dir}`), bin);
    assert.equal(resolveTool("codex", undefined, "/nonexistent"), undefined);
    assert.equal(resolveTool("codex", bin, "/nonexistent"), bin);
    assert.equal(resolveTool("codex", join(dir, "plain"), dir), undefined); // 不可执行
    assert.equal(resolveTool("codex", "codex", dir), undefined); // 配置必须是完整路径
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("回答在守护进程侧截断，避免超过 WebSocket 单条消息上限", async () => {
  const { clipAnswer, MAX_ANSWER_CHARS } = await import("./adapters.ts");
  assert.equal(clipAnswer("短").length, 1);
  assert.equal(clipAnswer("字".repeat(MAX_ANSWER_CHARS + 500)).length, MAX_ANSWER_CHARS);
});
