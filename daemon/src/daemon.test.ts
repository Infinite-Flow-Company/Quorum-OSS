import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import { Runner, TaskError, EchoExecutor, type Executor } from "./runner.ts";
import { SpaceConnection } from "./connection.ts";
import { parseConfig } from "./config.ts";
import { pairingCode } from "./cli.ts";
import type { DaemonToServer, TaskMsg } from "../../shared/protocol.ts";

const task = (id: string, deadline: number, extra: Partial<TaskMsg> = {}): TaskMsg => ({
  type: "task", task_id: id, mode: "read", question: "q", thread: [], asker_name: "a", member_name: "m", deadline, ...extra,
});

test("Runner：一次一个、按顺序；重复任务忽略", async () => {
  const order: string[] = [];
  const ex: Executor = {
    async run(t) {
      order.push(`start ${t.task_id}`);
      await new Promise((r) => setTimeout(r, 20));
      order.push(`end ${t.task_id}`);
      return { tool: "claude", model: "owner-model", effort: "medium", networked:t.task_id==='a', text: "ok", repo_ref: { branch: "main", commit: "c" } };
    },
  };
  const out: DaemonToServer[] = [];
  const r = new Runner(ex);
  const far = Date.now() + 10 * 60_000;
  r.enqueue("s", task("a", far), (m) => out.push(m));
  r.enqueue("s", task("b", far), (m) => out.push(m));
  r.enqueue("s", task("a", far), (m) => out.push(m));
  await r.idle();
  assert.deepEqual(order, ["start a", "end a", "start b", "end b"]);
  assert.deepEqual(out.map((m) => `${m.type}:${"task_id" in m ? m.task_id : ""}`), ["accepted:a", "accepted:b", "result:a", "result:b"]);
  assert.ok(out.filter((m) => m.type === "result").every((m) => m.model === "owner-model" && m.effort === "medium"));
  assert.deepEqual(out.filter(m=>m.type==='result').map(m=>m.networked),[true,false]);
});

test("Runner：排队时间算进截止；离截止不足 1 分钟不运行", async () => {
  let ran = false;
  const r = new Runner({ async run() { ran = true; throw new Error("x"); } });
  const out: DaemonToServer[] = [];
  r.enqueue("s", task("a", Date.now() + 30_000), (m) => out.push(m));
  await r.idle();
  assert.equal(ran, false);
  assert.deepEqual(out[1], { type: "error", task_id: "a", code: "expired" });
});

test("Runner：运行超时 → abort + expired；TaskError 原样回传", async () => {
  let aborted = false;
  const slow: Executor = {
    run: (_t, ctx) => new Promise((_, rej) => ctx.signal.addEventListener("abort", () => { aborted = true; rej(new Error("killed")); })),
  };
  const out: DaemonToServer[] = [];
  const r = new Runner(slow);
  r.enqueue("s", task("a", Date.now() + 60_000 + 50), (m) => out.push(m));
  await r.idle();
  assert.ok(aborted);
  assert.equal((out[1] as { code: string }).code, "expired");

  const dirty = new Runner({ async run() { throw new TaskError("dirty_worktree", "有未提交改动"); } });
  const out2: DaemonToServer[] = [];
  dirty.enqueue("s", task("b", Date.now() + 10 * 60_000), (m) => out2.push(m));
  await dirty.idle();
  assert.deepEqual(out2[1], { type: "error", task_id: "b", code: "dirty_worktree", message: "有未提交改动" });
});

test("EchoExecutor 回“收到”", async () => {
  const r = await new EchoExecutor(() => "codex").run(task("a", 0, { branch: "dev" }));
  assert.match(r.text, /收到/);
  assert.equal(r.repo_ref.branch, "dev");
});

test("Runner 停止时等待执行器清理，不启动排队任务", async () => {
  let entered = false, cleaned = false, runs = 0;
  const runner = new Runner({ run: (_task, ctx) => new Promise((_, reject) => {
    entered = true; runs++;
    ctx.signal.addEventListener("abort", () => {
      setTimeout(() => { cleaned = true; reject(new TaskError("expired")); }, 20);
    });
  }) });
  runner.enqueue("s", task("a", Date.now()+600000), () => {});
  runner.enqueue("s", task("b", Date.now()+600000), () => {});
  while (!entered) await new Promise((r) => setTimeout(r, 1));
  await runner.stop();
  assert.equal(cleaned, true);
  assert.equal(runs, 1);
});

test("parseConfig", () => {
  assert.equal(parseConfig('').network,true);
  assert.equal(parseConfig('network = false').network,false);
  assert.throws(()=>parseConfig('network = "false"'),/network/);
  const c = parseConfig(`server = "https://q.example.com/"\ntoken = "t"\ndefault_tool = "codex"\n[spaces.s1]\nwork_repo = "/r"\ngranted_dirs = ["/a"]\n`);
  assert.equal(c.server, "https://q.example.com");
  assert.deepEqual(c.spaces.s1, { work_repo: "/r", granted_dirs: ["/a"], auto_answer: false });
  assert.equal(parseConfig('[spaces.s1]\nauto_answer = true\n').spaces.s1.auto_answer, true);
  assert.throws(() => parseConfig(`default_tool = "gpt"`));
  assert.deepEqual(parseConfig(`default_tool = "codex"\n[tools]\ncodex = "/opt/codex/bin/codex"\n`).tools, { codex: "/opt/codex/bin/codex" });
  assert.throws(() => parseConfig(`[tools]\ngpt = "/x"\n`));
  assert.equal(parseConfig(`token = "t"`).tools, undefined);
  assert.deepEqual(parseConfig('[models.codex]\nmodel = "owner-model"\neffort = "medium"\n').models,
    { codex: { model: "owner-model", effort: "medium" } });
  assert.throws(() => parseConfig('[models.codex]\nmodel = "owner-model"\neffort = "bogus"\n'));
  assert.throws(() => parseConfig('[models.codex]\nmodel = ""\n'));
});

test("pairingCode 格式", () => {
  for (let i = 0; i < 50; i++) assert.match(pairingCode(), /^[A-HJ-NP-Z2-9]{8}$/);
});

test("SpaceConnection：带 token 连接、发 hello、收任务、断线暂存并重连补发", async () => {
  const wss = new WebSocketServer({ port: 0 });
  const port = (wss.address() as AddressInfo).port;
  const seen: { auth?: string; msgs: string[] }[] = [];
  wss.on("connection", (ws, req) => {
    const rec = { auth: req.headers.authorization, msgs: [] as string[] };
    seen.push(rec);
    ws.on("message", (d) => rec.msgs.push(d.toString()));
    if (seen.length === 1) ws.send(JSON.stringify(task("t1", Date.now() + 600_000)));
  });

  const tasks: TaskMsg[] = [];
  const conn = new SpaceConnection({
    server: `http://127.0.0.1:${port}`,
    spaceId: "s1",
    token: "tok",
    hello: () => ({ type: "hello", tool: "claude", auto_answer: true, daemon_version: "t" }),
    onTask: (t) => tasks.push(t),
    minBackoffMs: 20,
  });
  const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(f()); };
  try {
  conn.start();
  // 服务端可先下发 task，再处理客户端 hello；两边的收包事件需分别等到。
  await until(() => tasks.length === 1 && seen[0]?.msgs.length >= 1);
  assert.equal(seen[0].auth, "Bearer tok");
  assert.equal(JSON.parse(seen[0].msgs[0]).type, "hello");

  // 服务器断开 → 期间完成的结果暂存 → 重连后补发
  for (const c of wss.clients) c.terminate();
  await until(() => !conn.connected);
  conn.send({ type: "result", task_id: "t1", tool: "claude", text: "x", repo_ref: { branch: "main", commit: "c" } });
  await until(() => seen.length === 2 && seen[1].msgs.length >= 2);
  assert.equal(JSON.parse(seen[1].msgs[0]).type, "hello");
  assert.equal(JSON.parse(seen[1].msgs[1]).task_id, "t1");

  } finally {
    // 断言失败也关闭监听和客户端，避免测试进程一直挂起。
    conn.stop();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve, reject) => wss.close((error) => error ? reject(error) : resolve()));
  }
});

test("Runner 分流复用一次调用，转交标记与空输出不作为答案；本人问不分流", async () => {
  for (const text of ["QUORUM_NEED_OWNER: 需本人决定", "  ", "资料中的事实"]) {
    let calls = 0; const out: DaemonToServer[] = [];
    const r = new Runner({ async run() { calls++; return { tool: "codex", text, repo_ref: { branch: "main", commit: "abc" } }; } });
    r.enqueue("s", task("triage", Date.now() + 600000, { triage: true }), m => out.push(m));
    await r.idle();
    assert.equal(calls, 1);
    assert.equal(out[1].type, text === "资料中的事实" ? "result" : "handoff");
  }
});
