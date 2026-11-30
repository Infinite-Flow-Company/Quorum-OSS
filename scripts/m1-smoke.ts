/**
 * M1 本地端到端冒烟测试：wrangler dev（真 workerd：DO、SQLite、WebSocket）+ 假飞书接口 + 真守护进程。
 * 用法：node scripts/m1-smoke.ts
 * 验证：配对绑定、问自己（守护进程回“收到”）、重推去重、问同事离线、未绑定提示、守护进程断线后离线。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const ROOT = new URL("..", import.meta.url).pathname;
const WORKER_PORT = 8799;
const SPACE = "smoke";
const BOT = "ou_bot", ME = "ou_me", WANG = "ou_wang";

// ───── 假飞书 ─────
const replies: { messageId: string; msg_type: string; content: string }[] = [];
const reactions: string[] = [];
const fake = createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const url = req.url ?? "";
  const send = (v: unknown) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(v));
  };
  if (url.includes("tenant_access_token")) return send({ code: 0, tenant_access_token: "t", expire: 7200 });
  if (url.includes("/bot/v3/info")) return send({ code: 0, bot: { open_id: BOT } });
  let m = url.match(/\/messages\/([^/]+)\/reply/);
  if (m) {
    const b = JSON.parse(body);
    replies.push({ messageId: m[1], msg_type: b.msg_type, content: b.content });
    return send({ code: 0, data: {} });
  }
  m = url.match(/\/messages\/([^/]+)\/reactions/);
  if (m) {
    reactions.push(m[1]);
    return send({ code: 0, data: {} });
  }
  if (url.includes("/members")) return send({ code: 0, data: { items: [{ member_id: ME, name: "测试员" }, { member_id: WANG, name: "小王" }], has_more: false } });
  if (url.includes("container_id_type=thread"))
    return send({ code: 0, data: { items: [{ message_id: "omx", msg_type: "text", body: { content: JSON.stringify({ text: "根帖" }) }, sender: { id: WANG, sender_type: "user" } }] } });
  send({ code: 404 });
});
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
const FAKE = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

// ───── wrangler dev ─────
const tmp = mkdtempSync(join(tmpdir(), "quorum-smoke-"));
const persist = join(tmp, "state");
const spaces = { [SPACE]: { chat_id: "oc_1", repo_url: "https://github.com/acme/quorum", app_id: "a", app_secret: "s", verification_token: "vt" } };
writeFileSync(join(ROOT, "server/.dev.vars"), `SPACES='${JSON.stringify(spaces)}'\nFEISHU_BASE=${FAKE}\n`);

const procs: ChildProcess[] = [];
const wr = spawn("npx", ["wrangler", "dev", "--config", "server/wrangler.toml", "--port", String(WORKER_PORT), "--ip", "127.0.0.1", "--persist-to", persist], {
  cwd: ROOT,
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
});
procs.push(wr);
let wrLog = "";
wr.stdout!.on("data", (d) => (wrLog += d));
wr.stderr!.on("data", (d) => (wrLog += d));

const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, what: string, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if (await f()) return;
    } catch {}
    await sleep(200);
  }
  throw new Error(`等待超时：${what}`);
}

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || !detail ? "" : `  —— ${detail}`}`);
  if (!ok) failures++;
}

let evN = 0;
async function post(text: string, opts: { sender?: string; mentions?: [string, string][]; eventId?: string } = {}) {
  const eventId = opts.eventId ?? `ev_${++evN}`;
  const messageId = `om_${eventId}`;
  const mentions = (opts.mentions ?? [["@_user_1", BOT]]).map(([key, id]) => ({ key, id: { open_id: id }, name: id === BOT ? "Quorum" : "小王" }));
  const body = {
    schema: "2.0",
    header: { event_id: eventId, event_type: "im.message.receive_v1", token: "vt" },
    event: {
      sender: { sender_id: { open_id: opts.sender ?? ME }, sender_type: "user" },
      message: { message_id: messageId, chat_id: "oc_1", thread_id: "omt_1", message_type: "text", content: JSON.stringify({ text }), mentions },
    },
  };
  const r = await fetch(`${BASE}/feishu/events/${SPACE}`, { method: "POST", body: JSON.stringify(body) });
  return { status: r.status, messageId, eventId };
}
const repliesTo = (id: string) => replies.filter((r) => r.messageId === id);

function daemon(args: string[]) {
  return spawn("node", [join(ROOT, "daemon/src/cli.ts"), ...args], {
    env: { ...process.env, QUORUM_HOME: join(tmp, "home") },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

try {
  await until(async () => (await fetch(`${BASE}/healthz`)).ok, "wrangler dev 启动", 60000);
  check("Worker 启动", true);

  // 地址验证
  const ch = await fetch(`${BASE}/feishu/events/${SPACE}`, { method: "POST", body: JSON.stringify({ type: "url_verification", challenge: "c1", token: "vt" }) });
  check("地址验证返回 challenge", (await ch.json()).challenge === "c1");
  const bad = await fetch(`${BASE}/feishu/events/${SPACE}`, { method: "POST", body: JSON.stringify({ header: { token: "x" } }) });
  check("Verification Token 不对 → 401", bad.status === 401);

  // 登录 → 配对码
  const login = daemon(["login", "--space", SPACE, "--server", BASE, "--tool", "codex"]);
  let out = "";
  login.stdout!.on("data", (d) => (out += d));
  login.stderr!.on("data", (d) => (out += d));
  await new Promise((r) => login.on("exit", r));
  const code = out.match(/配对码：([A-Z0-9]+)/)?.[1];
  check("quorum login 得到配对码", !!code, out);

  // 守护进程启动（绑定前连接也被接受，便于绑定回复显示工具）
  const run = daemon(["run", "--echo"]);
  procs.push(run);
  let runLog = "";
  run.stdout!.on("data", (d) => (runLog += d));
  run.stderr!.on("data", (d) => (runLog += d));
  await until(() => runLog.includes("已连接"), "守护进程连上");
  check("守护进程绑定前即可连接", true);

  // 绑定
  const b = await post(`@_user_1 绑定 ${code!.toLowerCase()}`);
  await until(() => repliesTo(b.messageId).length > 0, "绑定回复");
  const bindText = JSON.parse(repliesTo(b.messageId)[0].content).text as string;
  check("绑定成功，显示名与上报工具正确", /测试员已接入。当前工具是 Codex/.test(bindText), bindText);

  // 问自己 → 守护进程回“收到”
  const q = await post("@_user_1 这个方案还缺什么？ 分支：dev");
  check("事件回调立即 200", q.status === 200);
  await until(() => repliesTo(q.messageId).length > 0, "回答");
  const ans = repliesTo(q.messageId)[0];
  check("回答是卡片，带 M1 收到、分支和帖子上下文条数", ans.msg_type === "interactive" && /收到/.test(ans.content) && /dev@0000000/.test(ans.content) && /上下文 1 条/.test(ans.content), ans.content.slice(0, 200));
  check("处理中加了表情", reactions.includes(q.messageId));

  // 重推去重
  await post("@_user_1 这个方案还缺什么？ 分支：dev", { eventId: q.eventId });
  await sleep(1500);
  check("同一事件重推不重复回复", repliesTo(q.messageId).length === 1, String(repliesTo(q.messageId).length));

  // 问未绑定的同事
  const w = await post("@_user_1 @_user_2 风险在哪", { mentions: [["@_user_1", BOT], ["@_user_2", WANG]] });
  await until(() => repliesTo(w.messageId).length > 0, "未绑定回复");
  check("同事未接入 → 提示", /小王还没有接入/.test(repliesTo(w.messageId)[0].content));

  // 帮助
  const h = await post("@_user_1");
  await until(() => repliesTo(h.messageId).length > 0, "帮助");
  check("只 @Quorum → 用法卡片", /Quorum 用法/.test(repliesTo(h.messageId)[0].content));

  // 守护进程断线 → 离线
  run.kill("SIGTERM");
  await sleep(1500);
  const off = await post("@_user_1 还在吗");
  await until(() => repliesTo(off.messageId).length > 0, "离线回复");
  check("守护进程断线 → 回复离线", /离线/.test(repliesTo(off.messageId)[0].content), repliesTo(off.messageId)[0].content);

  // 日志里不能出现正文
  check("Worker 日志不含消息正文", !/方案还缺什么|风险在哪|还在吗/.test(wrLog));
} catch (e) {
  failures++;
  console.log(`✗ ${(e as Error).message}`);
  console.log("---- wrangler 日志（末尾）----\n" + wrLog.slice(-3000));
} finally {
  for (const p of procs) p.kill("SIGTERM");
  fake.close();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(join(ROOT, "server/.dev.vars"), { force: true });
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}
