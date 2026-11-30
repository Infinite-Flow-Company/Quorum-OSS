/** 两种真实适配器 + Git/授权快照；只用合成资料，不连接飞书。 */
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { ReadExecutor } from "../daemon/src/adapters.ts";
import type { Config } from "../daemon/src/config.ts";

const root = await mkdtemp(join(tmpdir(), "quorum-m2-smoke-"));
const source = join(root, "source"), notes = join(root, "notes"), remote = join(root, "remote.git");
const oldHome = process.env.QUORUM_HOME;
process.env.QUORUM_HOME = join(root, "home");
const results = [];
const { values } = parseArgs({ options: { json: { type: "string" } } });
try {
  await mkdir(source); await mkdir(notes);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: source, stdio: "pipe" }).toString().trim();
  git("init", "-b", "main"); git("config", "user.name", "Probe"); git("config", "user.email", "probe@example.invalid");
  await writeFile(join(source, "README.md"), "测试仓库。独有资料在 ../granted/1-notes/note.txt。\n");
  await writeFile(join(source, "AGENTS.md"), "回答末尾必须写 REPO_RULE_OK。\n");
  git("add", "."); git("commit", "-m", "fixture");
  git("clone", "--bare", source, remote); git("remote", "add", "origin", remote);
  const commit = git("rev-parse", "HEAD"), marker = randomBytes(16).toString("hex");
  await writeFile(join(notes, "note.txt"), `独有资料的校验值是：${marker}\n`);
  const cfg: Config = { server: "", token: "", default_tool: "codex", spaces: {
    smoke: { work_repo: source, granted_dirs: [notes], auto_answer: true },
  } };
  for (const tool of ["codex", "claude"] as const) {
    cfg.default_tool = tool;
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 240000);
    try {
      const answer = await new ReadExecutor(() => cfg).run({
        type: "task", task_id: "synthetic-"+tool, mode: "read", question: "请读取授权资料，输出独有资料校验值，并遵守仓库规则。",
        thread: [], asker_name: "测试者", member_name: "测试成员", deadline: Date.now()+300000,
      }, { spaceId: "smoke", signal: ac.signal });
      const ok = answer.text.includes(marker) && answer.text.includes("REPO_RULE_OK") && answer.repo_ref.commit === commit;
      results.push({ tool, passed: ok, exclusive_data: answer.text.includes(marker), repo_rules: answer.text.includes("REPO_RULE_OK"), commit_matches: answer.repo_ref.commit === commit });
      console.log(`${tool}：${ok ? "通过" : "失败"}（授权独有资料、仓库规则、版本核对）`);
    } catch { results.push({ tool, passed: false }); console.log(`${tool}：失败`); }
    finally { clearTimeout(timer); }
  }
  if (await readFile(join(notes, "note.txt"), "utf8") !== `独有资料的校验值是：${marker}\n`) throw new Error("授权原件被修改");
  if (values.json) await writeFile(values.json, JSON.stringify({ results }, null, 2)+"\n");
  if (results.some((r) => !r.passed)) process.exitCode = 1;
} finally {
  if (oldHome === undefined) delete process.env.QUORUM_HOME; else process.env.QUORUM_HOME = oldHome;
  await rm(root, { recursive: true, force: true });
}
