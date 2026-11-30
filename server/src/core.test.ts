import { test } from "node:test";
import assert from "node:assert/strict";
import { SpaceCore, toIncoming, commitUrl, type Member, type SpaceStore, type Task, type IncomingFeishuMessage, type FeishuApi } from "./core.ts";
import type { FeishuReply } from "../../shared/messages.ts";
import type { HelloMsg, TaskMsg } from "../../shared/protocol.ts";

const BOT = "ou_bot", ME = "ou_me", WANG = "ou_wang";
const HASH_ME = "a".repeat(64), HASH_WANG = "b".repeat(64);

class MemStore implements SpaceStore {
  seen = new Set<string>();
  members = new Map<string, Member>();
  pairing = new Map<string, { hash: string; exp: number }>();
  tasks = new Map<string, Task>();
  initialized = false;
  markEventSeen(id: string) {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    return true;
  }
  getMemberByOpenId(o: string) { return this.members.get(o); }
  getMemberByTokenHash(h: string) { return [...this.members.values()].find((m) => m.agentBound && m.tokenHash === h); }
  upsertMember(m: Member) { this.initialized=true;this.members.set(m.openId, m); }
  membersInitialized() {return this.initialized;}
  removeMember(o:string,now:number) {
    const hash=this.members.get(o)?.tokenHash;
    this.members.delete(o);
    for(const [code,p] of this.pairing)if(p.hash===hash)this.pairing.delete(code);
    for(const t of this.tasks.values())if(t.memberId===o&&['processing','pending','sending'].includes(t.status))Object.assign(t,{status:'rejected',reason:'member_removed',updatedAt:now});
  }
  putPairing(c: string, h: string, exp: number) { this.pairing.set(c, { hash: h, exp }); }
  takePairing(c: string, now: number) {
    const p = this.pairing.get(c);
    this.pairing.delete(c);
    return p && p.exp > now ? p.hash : undefined;
  }
  insertTask(t: Task) { if (!this.tasks.has(t.id)) this.tasks.set(t.id, { ...t }); }
  getTask(id: string) { return this.tasks.get(id); }
  taskForMessage(chat:string,id:string){return [...this.tasks.values()].reverse().filter(t=>(t.chatId??"oc_1")===chat && (t.messageId===id||t.forwardedMessageId===id)).sort((a,b)=>b.createdAt-a.createdAt)[0];}
  updateTask(id: string, p: Partial<Task>) { Object.assign(this.tasks.get(id)!, p); }
  pendingTasks(memberId: string) { return [...this.tasks.values()].filter(t => t.memberId === memberId && t.status === "pending"); }
  dueTasks(now: number) { return [...this.tasks.values()].filter((t) => ["processing", "pending"].includes(t.status) && t.deadline <= now); }
  nextDeadline() {
    const d = [...this.tasks.values()].filter((t) => ["processing", "pending"].includes(t.status)).map((t) => t.deadline);
    return d.length ? Math.min(...d) : undefined;
  }
}

function setup(opts: { online?: string[]; hello?: Partial<HelloMsg>; reactionFails?: boolean; threadFails?: boolean; defaultBranch?: string; sourceUrl?: string } = {}) {
  let now = 1_000_000;
  const store = new MemStore();
  const replies: { messageId: string; r: FeishuReply }[] = [];
  const reactions: string[] = [];
  const sent: { memberId: string; task: TaskMsg }[] = [];
  const online = new Set(opts.online ?? []);
  const logs: Record<string, unknown>[] = [];
  const disconnected:string[]=[];
  const feishu: FeishuApi = {
    audience:async()=>({name:"测试群",memberIds:[],external:false}),
    upload: async a => a.kind+"_key",
    replyFile: async (messageId,key) => void replies.push({messageId,r:{msg_type:"file",content:{file_key:key}}}),
    message: async (id) => msg("原问题", { messageId: id }),
    botOpenId: async () => BOT,
    reply: async (messageId, r) => void replies.push({ messageId, r }),
    addReaction: async (id) => {
      if (opts.reactionFails) throw new Error("no");
      reactions.push(id);
    },
    userName: async (o) => ({ [ME]: "我", [WANG]: "小王" })[o],
    thread: async () => {
      if (opts.threadFails) throw new Error("feishu_im_v1_230027");
      return [{ senderName: "小李", isAgent: false, text: "上下文" }];
    },
    threadUrl: async () => opts.sourceUrl,
  };
  const core = new SpaceCore({
    config: { chatId: "oc_1", repoUrl: "https://github.com/acme/quorum.git", defaultBranch: opts.defaultBranch ?? "main" },
    store,
    feishu,
    daemons: {
      hello: (id) => (online.has(id) ? { type: "hello", tool: "codex", auto_answer: true, daemon_version: "t", triage: true, approval:true, ...opts.hello } : undefined),
      isOnline: (id) => online.has(id),
      send: (memberId, task) => (online.has(memberId) ? (sent.push({ memberId, task }), true) : false),
      disconnect:hash=>{disconnected.push(hash);},
    },
    now: () => now,
    log: { info: (event, meta) => void logs.push({ event, ...meta }) },
  });
  const bind = (openId: string, name: string, hash: string) => store.upsertMember({ id: openId, openId, name, tokenHash: hash,agentBound:true });
  return { core, store, feishu, replies, reactions, sent, online, bind, logs, disconnected, tick: (ms: number) => (now += ms) };
}

let n = 0;
function msg(text: string, extra: Partial<IncomingFeishuMessage> = {}): IncomingFeishuMessage {
  n++;
  const mentions = [
    { key: "@_user_1", openId: BOT, name: "Quorum" },
    { key: "@_user_2", openId: WANG, name: "小王" },
  ].filter((m) => text.includes(m.key));
  return { eventId: `ev${n}`, messageId: `om${n}`, chatId: "oc_1", messageType: "text", text, mentions, senderOpenId: ME, senderIsBot: false, ...extra };
}
const replyText = (r: FeishuReply) => JSON.stringify(r.content);

test("修订任务等待来源链接查询，再随任务下发", async () => {
  const sourceUrl = "https://example.invalid/source";
  const s = setup({ online: [ME], sourceUrl });
  s.bind(ME, "我", HASH_ME);
  await s.core.handleMessage(msg("@_user_1 修订：更新方案"));
  assert.equal(s.sent[0].task.mode, "revise");
  assert.equal(s.sent[0].task.thread_url, sourceUrl);
});

test("未指定分支时下发空间默认分支", async () => {
  const s = setup({ online: [ME], defaultBranch: "develop" });
  s.bind(ME, "我", HASH_ME);
  await s.core.handleMessage(msg("@_user_1 读取资料"));
  assert.equal(s.sent[0].task.branch, "develop");
});

test("问同事：下发任务、加表情；结果回到原消息", async () => {
  const s = setup({ online: [WANG] });
  s.bind(WANG, "小王", HASH_WANG);
  const m = msg("@_user_1 @_user_2 风险在哪？ 分支：dev");
  await s.core.handleMessage(m);
  assert.equal(s.sent.length, 1);
  const t = s.sent[0].task;
  assert.equal(t.mode, "read");
  assert.equal(t.question, "风险在哪？");
  assert.equal(t.branch, "dev");
  assert.equal(t.asker_name, "我");
  assert.equal(t.member_name, "小王");
  assert.equal(t.thread.length, 1);
  assert.deepEqual(s.reactions, [m.messageId]);
  assert.equal(s.replies.length, 0);

  await s.core.handleDaemonMessage(WANG, { type: "result", task_id: t.task_id, tool: "codex", text: "答案", repo_ref: { branch: "dev", commit: "abcdef1234" } });
  assert.equal(s.replies.length, 1);
  assert.equal(s.replies[0].messageId, m.messageId);
  assert.match(replyText(s.replies[0].r), /小王的 Agent/);
  assert.match(replyText(s.replies[0].r), /dev@abcdef1/);
  assert.equal(s.store.getTask(t.task_id)!.status, "done");
});

test("同一事件重推不重复处理", async () => {
  const s = setup({ online: [WANG] });
  s.bind(WANG, "小王", HASH_WANG);
  const m = msg("@_user_1 @_user_2 问题");
  await s.core.handleMessage(m);
  await s.core.handleMessage(m);
  assert.equal(s.sent.length, 1);
});

test("机器人自己的消息、没 @Quorum：忽略", async () => {
  const s = setup({ online: [WANG] });
  s.bind(WANG, "小王", HASH_WANG);
  await s.core.handleMessage(msg("@_user_1 @_user_2 问题", { senderIsBot: true }));
  await s.core.handleMessage(msg("@_user_2 问题"));
  assert.equal(s.sent.length + s.replies.length, 0);
});

test("问同事离线 → 转进待办", async () => {
  const s = setup();
  s.bind(WANG, "小王", HASH_WANG);
  const m = msg("@_user_1 @_user_2 问题");
  await s.core.handleMessage(m);
  assert.match(replyText(s.replies[0].r), /现在不在线/);
  assert.equal(s.store.getTask(m.eventId)!.status, "pending");
});

test("未绑定：被问者 / 自己 各有提示", async () => {
  const s = setup();
  await s.core.handleMessage(msg("@_user_1 @_user_2 问题"));
  await s.core.handleMessage(msg("@_user_1 我的问题"));
  assert.match(replyText(s.replies[0].r), /小王还没有接入/);
  assert.match(replyText(s.replies[1].r), /你还没有接入/);
});

test("关闭分流：别人问进待办；自己问不受影响", async () => {
  const s = setup({ online: [ME, WANG], hello: { auto_answer: false } });
  s.bind(WANG, "小王", HASH_WANG);
  s.bind(ME, "我", HASH_ME);
  await s.core.handleMessage(msg("@_user_1 @_user_2 问题"));
  assert.match(replyText(s.replies[0].r), /已转给/);
  await s.core.handleMessage(msg("@_user_1 我自己的问题"));
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].memberId, ME);
});

test("修订：只给自己；完成后回复带提交链接", async () => {
  const s = setup({ online: [ME], defaultBranch: "develop" });
  s.bind(ME, "我", HASH_ME);
  await s.core.handleMessage(msg("@_user_1 修订：改第 3 节"));
  const t = s.sent[0].task;
  assert.equal(t.mode, "revise");
  await s.core.handleDaemonMessage(ME, { type: "result", task_id: t.task_id, tool: "claude", model: "owner-model", effort: "high", text: "改了第 3 节", repo_ref: { branch: "main", commit: "1234567abc" } });
  assert.match(replyText(s.replies[0].r), /github\.com\/acme\/quorum\/commit\/1234567abc/);
  assert.match(replyText(s.replies[0].r), /提问默认读 develop/);
  assert.match(replyText(s.replies[0].r), /分支：main/);
  assert.match(replyText(s.replies[0].r), /配置模型 owner-model \/ high/);
});

test("错误代码对应文案；工作区不干净", async () => {
  const s = setup({ online: [ME] });
  s.bind(ME, "我", HASH_ME);
  await s.core.handleMessage(msg("@_user_1 修订：改"));
  await s.core.handleDaemonMessage(ME, { type: "error", task_id: s.sent[0].task.task_id, code: "dirty_worktree" });
  assert.match(replyText(s.replies[0].r), /未提交的改动/);
  assert.equal(s.store.getTask(s.sent[0].task.task_id)!.status, "failed");
});

test("超时：alarm 回复超时；之后迟到的结果丢弃", async () => {
  const s = setup({ online: [ME] });
  s.bind(ME, "我", HASH_ME);
  await s.core.handleMessage(msg("@_user_1 问题"));
  const t = s.sent[0].task;
  assert.equal(await s.core.handleAlarm(), t.deadline); // 还没到
  assert.equal(s.replies.length, 0);
  s.tick(10 * 60 * 1000);
  assert.equal(await s.core.handleAlarm(), undefined);
  assert.match(replyText(s.replies[0].r), /10 分钟内没有完成/);
  await s.core.handleDaemonMessage(ME, { type: "result", task_id: t.task_id, tool: "codex", text: "晚了", repo_ref: { branch: "main", commit: "x" } });
  assert.equal(s.replies.length, 1);
  assert.equal(s.store.getTask(t.task_id)!.status, "timeout");
});

test("别人的守护进程不能替别人交结果", async () => {
  const s = setup({ online: [WANG] });
  s.bind(WANG, "小王", HASH_WANG);
  s.bind(ME, "我", HASH_ME);
  await s.core.handleMessage(msg("@_user_1 @_user_2 问题"));
  await s.core.handleDaemonMessage(ME, { type: "result", task_id: s.sent[0].task.task_id, tool: "codex", text: "冒充", repo_ref: { branch: "main", commit: "x" } });
  assert.equal(s.replies.length, 0);
});

test("绑定：配对码有效 → 写入成员；无效 → 提示；只能用一次", async () => {
  const s = setup();
  assert.deepEqual(s.core.handlePairing({ code: "ABCD2345", token_hash: HASH_ME }), { ok: true });
  assert.equal(s.core.handlePairing({ code: "abc", token_hash: HASH_ME }).ok, false);
  await s.core.handleMessage(msg("@_user_1 绑定 abcd2345"));
  assert.equal(s.store.getMemberByOpenId(ME)?.tokenHash, HASH_ME);
  assert.match(replyText(s.replies[0].r), /我已接入/);
  assert.match(replyText(s.replies[0].r), /尚未上报工具/);
  assert.doesNotMatch(replyText(s.replies[0].r), /Claude Code|当前工具是/);
  await s.core.handleMessage(msg("@_user_1 绑定 ABCD2345"));
  assert.match(replyText(s.replies[1].r), /配对码无效/);
});

test("绑定：守护进程已上报时显示真实工具", async () => {
  for (const tool of ["codex", "claude"] as const) {
    const s = setup({ online: [ME], hello: { tool } });
    s.core.handlePairing({ code: "ABCD2345", token_hash: HASH_ME });
    await s.core.handleMessage(msg("@_user_1 绑定 ABCD2345"));
    assert.match(replyText(s.replies[0].r), new RegExp("当前工具是 " + (tool === "codex" ? "Codex" : "Claude Code")));
  }
});

test("配对码过期", async () => {
  const s = setup();
  s.core.handlePairing({ code: "ABCD2345", token_hash: HASH_ME });
  s.tick(10 * 60 * 1000 + 1);
  await s.core.handleMessage(msg("@_user_1 绑定 ABCD2345"));
  assert.match(replyText(s.replies[0].r), /配对码无效/);
});

test("加表情失败时改发处理中文本", async () => {
  const s = setup({ online: [WANG], reactionFails: true });
  s.bind(WANG, "小王", HASH_WANG);
  await s.core.handleMessage(msg("@_user_1 @_user_2 问题"));
  assert.match(replyText(s.replies[0].r), /正在处理/);
});

test("toIncoming 解析飞书事件", () => {
  const m = toIncoming({
    schema: "2.0",
    header: { event_id: "e1", event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_id: { open_id: ME }, sender_type: "user" },
      message: {
        message_id: "om1", chat_id: "oc_1", thread_id: "omt1", message_type: "text",
        content: JSON.stringify({ text: "@_user_1 你好" }),
        mentions: [{ key: "@_user_1", id: { open_id: BOT }, name: "Quorum" }],
      },
    },
  })!;
  assert.equal(m.text, "@_user_1 你好");
  assert.equal(m.threadId, "omt1");
  assert.equal(m.senderIsBot, false);
  assert.equal(m.mentions[0].openId, BOT);
  assert.equal(toIncoming({ header: { event_type: "other" } }), null);
});

test("新话题富文本：保留问题与真实 @，按本人或同事派发", async () => {
  for (const localized of [false, true]) {
    const target = localized ? WANG : ME;
    const s = setup({ online: [target] });
    s.bind(target, "测试成员", localized ? HASH_WANG : HASH_ME);
    const post = { title: "", content: [[
      { tag: "at", user_id: localized ? "@_user_1" : BOT },
      ...(localized ? [{ tag: "at", user_id: WANG }] : []),
      { tag: "text", text: " 项目 A 目前进展如何？" },
    ]] };
    const incoming = toIncoming({
      header: { event_id: "post-" + localized, event_type: "im.message.receive_v1" },
      event: { sender: { sender_id: { open_id: ME }, sender_type: "user" }, message: {
        message_id: "om-post", chat_id: "oc_1", message_type: "post",
        content: JSON.stringify(localized ? { zh_cn: post } : post),
        mentions: [
          { key: "@_user_1", id: { open_id: BOT }, name: "Quorum" },
          ...(localized ? [{ key: "@_user_2", id: { open_id: WANG }, name: "小王" }] : []),
        ],
      } },
    })!;
    await s.core.handleMessage(incoming);
    assert.equal(s.sent.length, 1);
    assert.equal(s.sent[0].memberId, target);
    assert.equal(s.sent[0].task.question, "项目 A 目前进展如何？");
  }
});

test("commitUrl", () => {
  assert.equal(commitUrl("git@github.com:a/b.git", "s"), "https://github.com/a/b/commit/s");
  assert.equal(commitUrl("https://gitee.com/a/b", "s"), "https://gitee.com/a/b/commit/s");
  assert.equal(commitUrl("https://example.com/a/b", "s"), undefined);
});

test("取帖子上下文失败：仍下发任务，日志留错误码", async () => {
  const s = setup({ online: [WANG], threadFails: true });
  s.bind(WANG, "小王", HASH_WANG);
  await s.core.handleMessage(msg("@_user_1 @_user_2 问题"));
  assert.equal(s.sent.length, 1);
  assert.deepEqual(s.sent[0].task.thread, []);
  assert.ok(s.logs.some((l) => l.event === "feishu.thread_failed" && l.error === "feishu_im_v1_230027"));
});

test("分流转交、空输出、异常和超时都进待办；不接受迟到答案", async () => {
  for (const kind of ["handoff", "empty", "error", "timeout", "mark"] as const) {
    const s = setup({ online: [WANG] }); s.bind(WANG, "小王", HASH_WANG);
    const m = msg("@_user_1 @_user_2 能承诺周五交付吗？");
    await s.core.handleMessage(m);
    assert.equal(s.sent[0].task.triage, true);
    if (kind === "timeout") { s.tick(600000); await s.core.handleAlarm(); }
    else await s.core.handleDaemonMessage(WANG, kind === "handoff"
      ? { type: "handoff", task_id: m.eventId, reason: "需要本人承诺" }
      : kind === "error" ? { type: "error", task_id: m.eventId, code: "tool_failed" }
      : { type: "result", task_id: m.eventId, tool: "codex", text: kind === "empty" ? " " : "QUORUM_NEED_OWNER: 本人承诺", repo_ref: { branch: "main", commit: "abcdef1" } });
    assert.equal(s.store.getTask(m.eventId)?.status, "pending", kind);
    assert.match(replyText(s.replies[0].r), /已转给/);
    await s.core.handleDaemonMessage(WANG, { type: "result", task_id: m.eventId, tool: "codex", text: "迟到", repo_ref: { branch: "main", commit: "abcdef1" } });
    assert.equal(s.replies.length, 1);
  }
});

test("旧守护进程不支持分流时转待办，不运行旧的自动回答", async () => {
  const s = setup({ online: [WANG], hello: { triage: false } }); s.bind(WANG, "小王", HASH_WANG);
  await s.core.handleMessage(msg("@_user_1 @_user_2 能答应吗？"));
  assert.equal(s.sent.length, 0); assert.equal(s.store.pendingTasks(WANG).length, 1);
});

test("待办三天过期在原帖通知一次；正文不进存储", async () => {
  const s = setup(); s.bind(WANG, "小王", HASH_WANG);
  const m = msg("@_user_1 @_user_2 不应该存储的正文"); await s.core.handleMessage(m);
  assert.ok(!JSON.stringify(s.store.getTask(m.eventId)).includes("不应该存储"));
  s.tick(3 * 24 * 3600000); await s.core.handleAlarm(); await s.core.handleAlarm();
  assert.equal(s.store.getTask(m.eventId)?.status, "expired");
  assert.equal(s.replies.length, 2); assert.match(replyText(s.replies[1].r), /已关闭/);
  await assert.rejects(s.core.inbox(WANG, m.eventId), /not_pending/);
});

test("待办只给本人；最新上下文变化拒绝回复；确认后原帖发一次", async () => {
  const s = setup(); s.bind(WANG, "小王", HASH_WANG);
  const m = msg("@_user_1 @_user_2 问题"); await s.core.handleMessage(m);
  assert.deepEqual(await s.core.inbox(ME), []);
  await assert.rejects(s.core.inbox(ME, m.eventId), /unauthorized/);
  const first = await s.core.inbox(WANG, m.eventId); assert.ok(!Array.isArray(first));
  const input = { action: "reply", text: "讨论后的结论", confirmed: true, tool: "claude", version: first.version };
  await assert.rejects(s.core.actOnInbox(ME, m.eventId, input), /unauthorized/);
  await assert.rejects(s.core.actOnInbox(WANG, m.eventId, { ...input, confirmed: false }), /bad_request/);
  s.feishu.thread = async () => [{ messageId: "new", senderName: "我", isAgent: false, text: "新增意见" }];
  await assert.rejects(s.core.actOnInbox(WANG, m.eventId, input), /context_changed/);
  assert.equal(s.replies.length, 1);
  const next = await s.core.inbox(WANG, m.eventId); assert.ok(!Array.isArray(next));
  const results = await Promise.allSettled([1, 2].map(() => s.core.actOnInbox(WANG, m.eventId, { ...input, version: next.version })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(s.replies.length, 2); assert.equal(s.replies[1].messageId, m.messageId);
  assert.match(replyText(s.replies[1].r), /经本人确认/);
});

test("上下文获取失败不回帖；婉拒和不确定发送均不可重复发送", async () => {
  for (const failed of [false, true]) {
    const s = setup(); s.bind(WANG, "小王", HASH_WANG);
    const m = msg("@_user_1 @_user_2 问题"); await s.core.handleMessage(m);
    const context = await s.core.inbox(WANG, m.eventId); assert.ok(!Array.isArray(context));
    const input = { action: "decline", text: "现在不能承诺", confirmed: true, tool: "codex", version: context.version };
    if (failed) {
      s.feishu.thread = async () => { throw new Error("permission_denied"); };
      await assert.rejects(s.core.actOnInbox(WANG, m.eventId, input), /permission_denied/);
      assert.equal(s.store.getTask(m.eventId)?.status, "pending");
      s.feishu.thread = async () => [{ senderName: "小李", isAgent: false, text: "上下文" }];
      s.feishu.reply = async () => { throw new Error("network_unknown"); };
      await assert.rejects(s.core.actOnInbox(WANG, m.eventId, input), /delivery_unknown/);
      assert.equal(s.store.getTask(m.eventId)?.status, "failed");
    } else {
      await s.core.actOnInbox(WANG, m.eventId, input);
      assert.equal(s.store.getTask(m.eventId)?.status, "declined");
    }
    await assert.rejects(s.core.actOnInbox(WANG, m.eventId, input), /not_pending/);
  }
});

test("同样正文的新消息也使话题指纹变化，待办可识别提问者", async () => {
  const s = setup(); s.bind(WANG, "小王", HASH_WANG);
  const m = msg("@_user_1 @_user_2 问题"); await s.core.handleMessage(m);
  s.feishu.thread = async () => [{ messageId: "old", senderName: "我", isAgent: false, text: "同样正文" }];
  const before = await s.core.inbox(WANG, m.eventId); assert.ok(!Array.isArray(before));
  assert.equal(before.asker.openId, ME); assert.equal(before.asker.name, "我");
  s.feishu.thread = async () => [{ messageId: "new", senderName: "我", isAgent: false, text: "同样正文" }];
  const after = await s.core.inbox(WANG, m.eventId); assert.ok(!Array.isArray(after));
  assert.notEqual(after.version, before.version);
});

async function pendingWithAttachments(names: string[]) {
  const {inspectAttachment,manifest}=await import('../../shared/attachments.ts');
  const s=setup();s.bind(WANG,'小王',HASH_WANG);
  const m=msg('@_user_1 @_user_2 需要本人确认');await s.core.handleMessage(m);
  const context=await s.core.inbox(WANG,m.eventId);assert.ok(!Array.isArray(context));
  const attachments=[];
  for(const name of names)attachments.push(await inspectAttachment(name,name.endsWith('.png')?Uint8Array.from([137,80,78,71,13,10,26,10,0]):new TextEncoder().encode('合成文件')));
  return {...s,m,attachments,input:{action:'reply',text:'见附件',tool:'codex',confirmed:true,version:context.version,attachments:attachments.map(manifest)}};
}

test('附件全部上传后再发卡片与文件，同一原帖支持图片/文件/混合',async()=>{
 for(const names of [['图.png'],['a.pdf'],['图.png','a.pdf','b.txt']]) {
  const s=await pendingWithAttachments(names),order:string[]=[];
  s.feishu.upload=async a=>{order.push('upload:'+a.name);return a.name+'_key';};
  const original=s.feishu.reply;s.feishu.reply=async(id,r)=>{order.push('card');return original(id,r);};
  s.feishu.replyFile=async id=>{assert.equal(id,s.m.messageId);order.push('file');};
  const out=await s.core.actOnInbox(WANG,s.m.eventId,s.input,s.attachments);
  assert.equal(out.ok,true);assert.deepEqual(order.slice(0,names.length),names.map(n=>'upload:'+n));
  assert.equal(order[names.length],'card');
  assert.equal(s.store.getTask(s.m.eventId)?.status,'done');
  if(names.includes('图.png'))assert.match(replyText(s.replies[1].r),/图.png_key/);
 }
});

test('上传中途失败不发消息，保留待办并逐项说明结果',async()=>{
 const s=await pendingWithAttachments(['图.png','a.pdf']);let uploads=0;
 s.feishu.upload=async()=>{if(++uploads===2)throw new Error('fail');return 'key';};
 await assert.rejects(s.core.actOnInbox(WANG,s.m.eventId,s.input,s.attachments),(e:any)=>{
  assert.equal(e.delivery.card,'not_sent');assert.deepEqual(e.delivery.uploads.map((f:any)=>f.status),['sent','unknown']);
  assert.equal(e.delivery.files[0].status,'not_sent');return /upload_failed/.test(e.message);
 });
 assert.equal(s.replies.length,1);assert.equal(s.store.getTask(s.m.eventId)?.status,'pending');
});

test('上传后话题变化拒绝旧回复，未发卡片；附件哈希不匹配也拒绝',async()=>{
 const s=await pendingWithAttachments(['图.png']);let uploads=0;
 s.feishu.upload=async()=>{uploads++;s.feishu.thread=async()=>[{messageId:'new',senderName:'同事',isAgent:false,text:'新意见'}];return 'key';};
 await assert.rejects(s.core.actOnInbox(WANG,s.m.eventId,{...s.input,attachments:[{...s.input.attachments[0],sha256:'0'.repeat(64)}]},s.attachments),/confirmation_mismatch/);
 assert.equal(uploads,0);
 await assert.rejects(s.core.actOnInbox(WANG,s.m.eventId,s.input,s.attachments),/context_changed/);
 assert.equal(s.replies.length,1);assert.equal(s.store.getTask(s.m.eventId)?.status,'pending');
});

test('卡片已发、部分文件失败明确标出已发和未知；整条不能重复回帖',async()=>{
 const s=await pendingWithAttachments(['a.pdf','b.txt']);let count=0;
 s.feishu.replyFile=async()=>{if(++count===2)throw new Error('lost response');};
 await assert.rejects(s.core.actOnInbox(WANG,s.m.eventId,s.input,s.attachments),(e:any)=>{
  assert.equal(e.delivery.card,'sent');assert.deepEqual(e.delivery.files.map((f:any)=>f.status),['sent','unknown']);return true;
 });
 assert.equal(s.store.getTask(s.m.eventId)?.status,'failed');
 await assert.rejects(s.core.actOnInbox(WANG,s.m.eventId,s.input,s.attachments),/not_pending/);
 assert.equal(count,2);
});

test('附件权限与敏感检查在上传前执行，其他成员和普通自动任务不能借此上传',async()=>{
 const s=await pendingWithAttachments(['a.pdf']);let uploads=0;s.feishu.upload=async()=>{uploads++;return 'key';};
 await assert.rejects(s.core.actOnInbox(ME,s.m.eventId,s.input,s.attachments),/unauthorized/);
 await assert.rejects(s.core.actOnInbox(WANG,s.m.eventId,{...s.input,confirmed:false},s.attachments),/bad_request/);
 await assert.rejects(s.core.actOnInbox(WANG,s.m.eventId,s.input,[{name:'.env',bytes:new TextEncoder().encode('secret')}]),/private_attachment/);
 s.store.updateTask(s.m.eventId,{status:'processing'});
 await assert.rejects(s.core.actOnInbox(WANG,s.m.eventId,s.input,s.attachments),/not_pending/);
 assert.equal(uploads,0);
});

test('收附件仅本人未过期任务可取，离线待办按打开时取，限量且明确失败',async()=>{
  const s=setup();s.bind(ME,'我',HASH_ME);s.bind(WANG,'小王',HASH_WANG);
  const m=msg('@_user_1 @_user_2 看附件');await s.core.handleMessage(m);
  const refs=Array.from({length:7},(_,i)=>({messageId:'om-file'+i,key:'key'+i,type:'file' as const,name:i===1?'clip.mp4':`note${i}.pdf`}));
  let calls=0;s.feishu.resourceRefs=async()=>refs;s.feishu.downloadResource=async(ref)=>{calls++;if(ref.key==='key2')throw Error('network');if(ref.key==='key3')throw Error('resource_size_limit');return new TextEncoder().encode('synthetic');};
  await assert.rejects(s.core.inbound(ME,m.eventId),/not_found/);assert.equal(calls,0);
  const batch=await s.core.inbound(WANG,m.eventId);
  assert.deepEqual(batch.items.map(x=>x.status),['attached','unsupported','download_failed','limit','attached','limit','limit']);assert.equal(calls,4);
  assert.equal(batch.files.length,2);s.tick(4*24*3600000);await assert.rejects(s.core.inbound(WANG,m.eventId),/not_pending/);
});
test('收附件合计预算在每次读取前扣减，空列表不下载，消息位置错误拒绝',async()=>{
  const s=setup();s.bind(WANG,'小王',HASH_WANG);const m=msg('@_user_1 @_user_2 看附件');await s.core.handleMessage(m);
  s.feishu.resourceRefs=async()=>[];assert.deepEqual(await s.core.inbound(WANG,m.eventId),{items:[],files:[]});
  s.feishu.resourceRefs=async()=>[0,1].map(i=>({messageId:'om'+i,key:'key'+i,type:'file',name:'a.pdf'}));
  const budgets:number[]=[];s.feishu.downloadResource=async(_,max)=>{budgets.push(max);return new Uint8Array(12*1024*1024);};
  const b=await s.core.inbound(WANG,m.eventId);assert.deepEqual(budgets,[20*1024*1024,8*1024*1024]);assert.deepEqual(b.items.map(x=>x.status),['attached','limit']);
  s.feishu.message=async()=>msg('x',{chatId:'other'});await assert.rejects(s.core.inbound(WANG,m.eventId),/wrong_chat/);
});
test('资源键变化进入待办话题指纹，新守护进程才接收取件标记',async()=>{
  const s=setup({online:[WANG],hello:{inbound:true}});s.bind(WANG,'小王',HASH_WANG);const m=msg('@_user_1 @_user_2 看附件');await s.core.handleMessage(m);
  assert.equal(s.sent[0].task.inbound,true);await s.core.handleDaemonMessage(WANG,{type:'handoff',task_id:m.eventId,reason:'need_owner'});
  let key='one';s.feishu.resourceRefs=async()=>[{messageId:'file',key,type:'file',name:'a.pdf'}];
  const a=await s.core.inbox(WANG,m.eventId);key='two';const b=await s.core.inbox(WANG,m.eventId);
  assert.ok(!Array.isArray(a)&&!Array.isArray(b));assert.notEqual(a.version,b.version);
});

test('收到 JPEG 按文件头识别并命名为 jpg，PNG 保留；未知图像编码不伪装成 PNG',async()=>{
  const s=setup();s.bind(WANG,'小王',HASH_WANG);const m=msg('@_user_1 @_user_2 看截图');await s.core.handleMessage(m);
  s.feishu.resourceRefs=async()=>[0,1,2].map(i=>({messageId:'image'+i,key:String(i),type:'image',name:'image.png'}));
  s.feishu.downloadResource=async r=>Uint8Array.from(r.key==='0'?[255,216,255,224]:r.key==='1'?[137,80,78,71,13,10,26,10]:[82,73,70,70]);
  const batch=await s.core.inbound(WANG,m.eventId);
  assert.deepEqual(batch.items.map(x=>[x.name,x.status]),[['image.jpg','attached'],['image.png','attached'],['image.png','unsupported']]);
  assert.deepEqual(batch.files.map(f=>f.name),['image.jpg','image.png']);assert.equal(batch.files[0].bytes[0],255);
});

test('v0.7.1 多群保留来源，外部群仅别人的提问转待办',async()=>{
 const s=setup({online:[ME,WANG]});s.bind(ME,'我',HASH_ME);s.bind(WANG,'小王',HASH_WANG);
 s.feishu.audience=async chat=>({name:chat,memberIds:chat==='oc_out'?[ME,'ou_guest']:[ME,WANG],external:chat==='oc_out'});
 await s.core.handleMessage(msg('@_user_1 @_user_2 问A',{chatId:'oc_a'}));
 await s.core.handleMessage(msg('@_user_1 @_user_2 问B',{chatId:'oc_b'}));
 assert.deepEqual(s.sent.map(x=>x.task.question),['问A','问B']);
 assert.deepEqual([...s.store.tasks.values()].map(t=>t.chatId),['oc_a','oc_b']);
 const out=msg('@_user_1 @_user_2 需决定',{chatId:'oc_out'});await s.core.handleMessage(out);
 const self=msg('@_user_1 我的资料',{chatId:'oc_out'});await s.core.handleMessage(self);
 assert.equal(s.sent.length,3);assert.equal(s.store.getTask(out.eventId)?.reason,'external');
 assert.equal(s.store.getTask(self.eventId)?.status,'processing');assert.match(s.store.getTask(self.eventId)!.notes!.join(''),/公司以外的人/);
});
test('v0.7 等待模型期间群变外部会阻止自动回卡；查群失败不运行 Agent',async()=>{
 const s=setup({online:[WANG]});s.bind(WANG,'小王',HASH_WANG);let ids=[WANG];
 s.feishu.audience=async()=>({name:'A',memberIds:ids,external:ids.length>1});const m=msg('@_user_1 @_user_2 资料',{chatId:'A'});await s.core.handleMessage(m);
 ids.push('guest');await s.core.handleDaemonMessage(WANG,{type:'result',task_id:m.eventId,tool:'codex',text:'不得自动公开的答案',repo_ref:{branch:'main',commit:'a'}});
 assert.equal(s.store.getTask(m.eventId)?.status,'pending');assert.ok(!JSON.stringify(s.replies).includes('不得自动公开的答案'));
 s.feishu.audience=async()=>{throw Error('network');};const m2=msg('@_user_1 @_user_2 资料',{chatId:'B'});await s.core.handleMessage(m2);assert.equal(s.sent.length,1);assert.equal(s.store.getTask(m2.eventId)?.status,'pending');
});
test('v0.6 拟回目标群与完整成员集合进入确认指纹，换群/换人均须重新确认',async()=>{
 const s=setup();s.bind(WANG,'小王',HASH_WANG);let ids=[WANG,'guest'];
 s.feishu.audience=async chat=>({name:'目标群 '+chat,memberIds:ids,external:true});
 const m=msg('@_user_1 @_user_2 确认',{chatId:'oc_b'});await s.core.handleMessage(m);
 s.feishu.message=async id=>msg('原问题',{messageId:id,chatId:'oc_b'});
 const first=await s.core.inbox(WANG,m.eventId);assert.ok(!Array.isArray(first));assert.deepEqual(first.audience,{chatId:'oc_b',name:'目标群 oc_b',external:true,memberCount:2});
 ids=[WANG,'different_guest'];await assert.rejects(s.core.actOnInbox(WANG,m.eventId,{action:'reply',text:'确认正文',version:first.version,confirmed:true,tool:'codex'}),/context_changed/);
 const fresh=await s.core.inbox(WANG,m.eventId);assert.ok(!Array.isArray(fresh));
 s.feishu.message=async id=>msg('错误来源',{messageId:id,chatId:'oc_other'});await assert.rejects(s.core.inbound(WANG,m.eventId),/wrong_chat/);
});
test('v0.6 新成员绑定通知一次，重新绑定不重复提醒',async()=>{
 const s=setup();const notices:string[]=[];s.feishu.sendText=async(chat,text)=>{notices.push(chat+' '+text);};
 for(let i=0;i<2;i++){s.core.handlePairing({code:'ABCD1234',token_hash:HASH_ME});await s.core.handleMessage(msg('@_user_1 绑定 ABCD1234'));}
 assert.equal(notices.length,1);assert.match(notices[0],/公司内同事/);
});

test('v0.6.1 添加免安装成员、去重及权限；免安装成员能提问和邀请，不能冒充有 Agent',async()=>{
 const s=setup({online:[ME]});s.bind(ME,'我',HASH_ME);
 await s.core.handleMessage(msg('@_user_1 添加成员 @_user_2',{senderOpenId:'ou_guest'}));
 assert.equal(s.store.getMemberByOpenId(WANG),undefined);assert.match(replyText(s.replies.at(-1)!.r),/只有 Quorum 成员/);
 await s.core.handleMessage(msg('@_user_1 添加成员 @_user_2'));
 const added=s.store.getMemberByOpenId(WANG)!;assert.equal(added.agentBound,false);
 assert.equal(s.store.getMemberByTokenHash(added.tokenHash),undefined);
 assert.match(replyText(s.replies.at(-1)!.r),/授权目录.*资料/);
 await s.core.handleMessage(msg('@_user_1 添加成员 @_user_2'));
 assert.match(replyText(s.replies.at(-1)!.r),/已经是成员/);assert.equal(s.store.getMemberByOpenId(WANG)!.tokenHash,added.tokenHash);
 s.feishu.audience=async()=>({name:'团队',memberIds:[ME,WANG],external:false});
 await s.core.handleMessage(msg('@_user_1 @_user_2 问我',{senderOpenId:WANG,mentions:[{key:'@_user_1',openId:BOT,name:'Quorum'},{key:'@_user_2',openId:ME,name:'我'}]}));
 assert.equal(s.sent.length,1);assert.equal(s.sent[0].memberId,ME);
 await s.core.handleMessage(msg('@_user_1 @_user_2 问小王'));
 assert.match(replyText(s.replies.at(-1)!.r),/还没有接入自己的 Agent/);assert.equal(s.sent.length,1);
 await s.core.handleMessage(msg('@_user_1 添加成员 @_user_2',{senderOpenId:WANG,mentions:[{key:'@_user_1',openId:BOT,name:'Quorum'},{key:'@_user_2',openId:'ou_third',name:'同事'}]}));
 assert.equal(s.store.getMemberByOpenId('ou_third')?.agentBound,false);
});

test('v0.6.1 首位绑定初始化；此后非成员不能绑定；添加后才可接 Agent',async()=>{
 const s=setup();s.core.handlePairing({code:'FIRST001',token_hash:HASH_ME});
 await s.core.handleMessage(msg('@_user_1 绑定 FIRST001'));
 assert.equal(s.store.getMemberByOpenId(ME)?.agentBound,true);
 s.core.handlePairing({code:'WANG0001',token_hash:HASH_WANG});
 await s.core.handleMessage(msg('@_user_1 绑定 WANG0001',{senderOpenId:WANG}));
 assert.match(replyText(s.replies.at(-1)!.r),/绑定只能给已有成员/);assert.equal(s.store.getMemberByOpenId(WANG),undefined);
 await s.core.handleMessage(msg('@_user_1 添加成员 @_user_2'));
 await s.core.handleMessage(msg('@_user_1 绑定 WANG0001',{senderOpenId:WANG}));
 assert.equal(s.store.getMemberByTokenHash(HASH_WANG)?.openId,WANG);
 const newer='c'.repeat(64);s.core.handlePairing({code:'WANG0002',token_hash:newer});
 await s.core.handleMessage(msg('@_user_1 绑定 WANG0002',{senderOpenId:WANG}));
 assert.equal(s.store.getMemberByTokenHash(HASH_WANG),undefined);assert.ok(s.disconnected.includes(HASH_WANG));
});

test('v0.6.1 移除撤销任务、凭证、连接；不能重绑或自助添加，所在群转待办',async()=>{
 const s=setup({online:[WANG,ME]});s.bind(ME,'我',HASH_ME);s.bind(WANG,'小王',HASH_WANG);
 s.feishu.audience=async()=>({name:'团队',memberIds:[ME,WANG],external:false});
 const question=msg('@_user_1 @_user_2 问小王');await s.core.handleMessage(question);
 assert.equal(s.sent.length,1);
 await s.core.handleMessage(msg('@_user_1 移除成员 @_user_2'));
 assert.equal(s.store.getMemberByTokenHash(HASH_WANG),undefined);assert.ok(s.disconnected.includes(HASH_WANG));
 assert.equal(s.store.getTask(question.eventId)?.status,'rejected');
 const before=s.replies.length;
 await s.core.handleDaemonMessage(WANG,{type:'result',task_id:question.eventId,tool:'codex',text:'迟到答案',repo_ref:{branch:'main',commit:'x'}});
 assert.equal(s.replies.length,before);
 s.core.handlePairing({code:'WANG0003',token_hash:HASH_WANG});
 await s.core.handleMessage(msg('@_user_1 绑定 WANG0003',{senderOpenId:WANG}));
 assert.equal(s.store.getMemberByOpenId(WANG),undefined);
 await s.core.handleMessage(msg('@_user_1 添加成员 @_user_2',{senderOpenId:WANG}));
 assert.equal(s.store.getMemberByOpenId(WANG),undefined);
 await s.core.handleMessage(msg('@_user_1 移除成员 @_user_2',{senderOpenId:WANG}));
 assert.ok(s.store.getMemberByOpenId(ME));
 const outside=msg('@_user_1 @_user_2 问我',{senderOpenId:WANG,mentions:[{key:'@_user_1',openId:BOT,name:'Quorum'},{key:'@_user_2',openId:ME,name:'我'}]});
 await s.core.handleMessage(outside);assert.equal(s.store.getTask(outside.eventId)?.status,'processing');assert.equal(s.sent.length,2);
 // 清空成员也不能重新触发“首位成员”入口。
 s.store.removeMember(ME,1000000);
 await s.core.handleMessage(msg('@_user_1 绑定 WANG0003',{senderOpenId:WANG}));
 assert.equal(s.store.members.size,0);
});

test('v0.6.1 查询飞书期间被移除，进行中的绑定不能重新创建成员',async()=>{
 const s=setup();s.bind(ME,'我',HASH_ME);s.bind(WANG,'小王',HASH_WANG);
 s.core.handlePairing({code:'WANG0004',token_hash:'c'.repeat(64)});
 s.feishu.userName=async()=>{s.store.removeMember(WANG,1000000);return '小王';};
 await s.core.handleMessage(msg('@_user_1 绑定 WANG0004',{senderOpenId:WANG}));
 assert.equal(s.store.getMemberByOpenId(WANG),undefined);assert.match(replyText(s.replies.at(-1)!.r),/绑定只能给已有成员/);
});

test('v0.6.1 本人回复途中被移除，不能发帖或把撤销的待办恢复成 pending',async()=>{
 const s=setup();s.bind(ME,'我',HASH_ME);s.bind(WANG,'小王',HASH_WANG);
 const q=msg('@_user_1 @_user_2 请决定');await s.core.handleMessage(q);
 const context=await s.core.inbox(WANG,q.eventId);assert.ok(!Array.isArray(context));
 const original=s.feishu.message;s.feishu.message=async id=>{s.store.removeMember(WANG,1000000);return original(id);};
 const before=s.replies.length;
 await assert.rejects(s.core.actOnInbox(WANG,q.eventId,{action:'reply',text:'不能发送',version:context.version,confirmed:true,tool:'codex'}),/unauthorized/);
 assert.equal(s.replies.length,before);assert.equal(s.store.getTask(q.eventId)?.status,'rejected');
});

test('v0.6.1 附件上传期间被移除，不发布卡片也不复活待办',async()=>{
 const s=await pendingWithAttachments(['a.pdf']);const before=s.replies.length;
 s.feishu.upload=async()=>{s.store.removeMember(WANG,1000000);return 'uploaded-key';};
 await assert.rejects(s.core.actOnInbox(WANG,s.m.eventId,s.input,s.attachments),/unauthorized/);
 assert.equal(s.replies.length,before);assert.equal(s.store.getTask(s.m.eventId)?.status,'rejected');
});

async function approvalFixture(ordinary=false) {
 const s=setup({online:[WANG]});s.bind(WANG,'小王',HASH_WANG);
 const sources=new Map<string,IncomingFeishuMessage>();let replyId=0;
 s.feishu.audience=async()=>({name:'测试外部群',memberIds:[ME,WANG],external:true});
 s.feishu.reply=async(messageId,r)=>{s.replies.push({messageId,r});return 'forward-'+(++replyId);};
 s.feishu.message=async id=>{const source=sources.get(id);if(!source)throw Error('missing source');return source;};
 const original=msg('@_user_1 @_user_2 资料里有哪些建议？',{threadId:ordinary?undefined:'thread-1'});sources.set(original.messageId,original);
 await s.core.handleMessage(original);
 const pending=s.store.getTask(original.eventId)!;
 const approve=(extra:Partial<IncomingFeishuMessage>={})=>msg('@_user_1 同意',{senderOpenId:WANG,threadId:original.threadId,parentId:pending.forwardedMessageId,...extra});
 return {...s,sources,original,pending,approve};
}

test('v0.7 本人回复转交消息后只读回答；新执行ID、去重及经本人同意标注',async()=>{
 const s=await approvalFixture();s.tick(1);const approval=s.approve();
 await s.core.handleMessage(approval);await s.core.handleMessage(approval);
 assert.equal(s.sent.length,1);const t=s.sent[0].task;
 assert.equal(t.task_id,approval.eventId);assert.notEqual(t.task_id,s.pending.id);assert.equal(t.mode,'read');assert.equal(t.triage,false);assert.equal(t.approved,true);
 assert.equal(s.store.getTask(s.pending.id)?.status,'done');
 await s.core.handleDaemonMessage(WANG,{type:'result',task_id:t.task_id,tool:'codex',text:'基于资料的分析，最终以小王本人决定为准',repo_ref:{branch:'main',commit:'1234567'}});
 assert.equal(s.replies.at(-1)!.messageId,s.original.messageId);
 assert.match(replyText(s.replies.at(-1)!.r),/经本人同意/);assert.match(replyText(s.replies.at(-1)!.r),/本人未审阅内容/);assert.doesNotMatch(replyText(s.replies.at(-1)!.r),/经本人确认/);
 await s.core.handleMessage(s.approve());assert.equal(s.sent.length,1);
});

test('v0.7 非本人和跨群同意无效；离线及旧版本保留待办，不排队',async()=>{
 const s=await approvalFixture();
 await s.core.handleMessage(s.approve({senderOpenId:ME}));assert.match(replyText(s.replies.at(-1)!.r),/只有被问的本人/);
 await s.core.handleMessage(s.approve({chatId:'other'}));assert.match(replyText(s.replies.at(-1)!.r),/没有你的待办/);
 s.online.delete(WANG);await s.core.handleMessage(s.approve());assert.match(replyText(s.replies.at(-1)!.r),/上线后再回复/);assert.equal(s.store.getTask(s.pending.id)?.status,'pending');assert.equal(s.sent.length,0);
 const old=setup({online:[WANG],hello:{approval:false}});old.bind(WANG,'小王',HASH_WANG);old.feishu.audience=async()=>({name:'群',memberIds:[],external:true});
 const q=msg('@_user_1 @_user_2 问题');await old.core.handleMessage(q);
 await old.core.handleMessage(msg('@_user_1 同意',{senderOpenId:WANG,parentId:q.messageId}));assert.match(replyText(old.replies.at(-1)!.r),/更新并重启/);assert.equal(old.sent.length,0);
});

test('v0.7 婉拒仅回复原问题，不调用AI，重复操作不重复发出',async()=>{
 const s=await approvalFixture();const decline=s.approve({text:'@_user_1 婉拒 资料暂不对外提供'});
 await s.core.handleMessage(decline);const count=s.replies.length;
 assert.equal(s.store.getTask(s.pending.id)?.status,'declined');assert.equal(s.sent.length,0);assert.match(replyText(s.replies.at(-1)!.r),/资料暂不对外提供/);assert.equal(s.replies.at(-1)!.messageId,s.original.messageId);
 await s.core.handleMessage(decline);assert.equal(s.replies.length,count);
});

test('v0.7 普通群多条待办不盲选；明确回复的待办优先，不能操作别人的待办',async()=>{
 const s=await approvalFixture(true);const second=msg('@_user_1 @_user_2 第二个问题');s.sources.set(second.messageId,second);s.tick(1);await s.core.handleMessage(second);
 await s.core.handleMessage(s.approve({parentId:undefined}));assert.match(replyText(s.replies.at(-1)!.r),/多条你的待办/);assert.equal(s.sent.length,0);
 await s.core.handleMessage(s.approve());assert.equal(s.sent.length,1);assert.equal(s.store.getTask(s.original.eventId)?.reason,'approved');assert.equal(s.store.getTask(second.eventId)?.status,'pending');
});

test('v0.7 老待办无话题元数据时从飞书恢复，话题间不串，过期不执行',async()=>{
 const s=await approvalFixture();s.store.getTask(s.pending.id)!.threadId=undefined;
 await s.core.handleMessage(s.approve({parentId:undefined,threadId:'other-thread'}));assert.equal(s.sent.length,0);
 await s.core.handleMessage(s.approve({parentId:undefined}));assert.equal(s.sent.length,1);
 const expired=await approvalFixture();expired.tick(4*24*3600_000);await expired.core.handleMessage(expired.approve());assert.equal(expired.sent.length,0);assert.match(replyText(expired.replies.at(-1)!.r),/没有你的待办/);
});

test('v0.7 同意后受众改变，重新转待办而不发布答案',async()=>{
 const s=await approvalFixture();await s.core.handleMessage(s.approve());const id=s.sent[0].task.task_id;
 s.feishu.audience=async()=>({name:'测试外部群',memberIds:[ME,WANG,'new-guest'],external:true});
 await s.core.handleDaemonMessage(WANG,{type:'result',task_id:id,tool:'codex',text:'不能发出的答案',repo_ref:{branch:'main',commit:'1'}});
 assert.equal(s.store.getTask(id)?.status,'pending');assert.equal(s.store.getTask(id)?.approved,false);assert.ok(!JSON.stringify(s.replies).includes('不能发出的答案'));
});

test('v0.7 内部群含非成员照常自动答；外部标记缺失则转待办',async()=>{
 const s=setup({online:[WANG]});s.bind(WANG,'小王',HASH_WANG);s.feishu.audience=async()=>({name:'内部群',memberIds:[ME,WANG,'guest'],external:false});
 await s.core.handleMessage(msg('@_user_1 @_user_2 项目进展'));assert.equal(s.sent.length,1);
 s.feishu.audience=async()=>({name:'未知群',memberIds:[]} as any);const q=msg('@_user_1 @_user_2 项目进展');await s.core.handleMessage(q);assert.equal(s.sent.length,1);assert.equal(s.store.getTask(q.eventId)?.status,'pending');
});

test('v0.7.1 本人在外部群只@机器人或显式@自己都直接回答，提醒只出现一次',async()=>{
 for(const explicit of [false,true]){
  const s=setup({online:[ME],hello:{auto_answer:false}});s.bind(ME,'我',HASH_ME);
  s.feishu.audience=async()=>({name:'外部群',memberIds:[ME,'guest'],external:true});
  const q=msg(explicit?'@_user_1 @_user_2 问自己':'@_user_1 问自己',explicit?{mentions:[{key:'@_user_1',openId:BOT,name:'Quorum'},{key:'@_user_2',openId:ME,name:'我'}]}:{});
  await s.core.handleMessage(q);assert.equal(s.sent.length,1);assert.equal(s.sent[0].task.triage,false);
  await s.core.handleDaemonMessage(ME,{type:'result',task_id:q.eventId,tool:'codex',text:'本人主动问答内容',repo_ref:{branch:'main',commit:'1234567'}});
  assert.equal(s.store.getTask(q.eventId)?.status,'done');const body=replyText(s.replies.at(-1)!.r);
  assert.equal((body.match(/本群有公司以外的人/g)??[]).length,1);assert.ok(body.indexOf('本群有公司以外的人')<body.indexOf('本人主动问答内容'));
 }
});

test('v0.7.1 本人在外部群修订直接下发修订，完成卡片也显示外部群提醒',async()=>{
 const s=setup({online:[ME]});s.bind(ME,'我',HASH_ME);s.feishu.audience=async()=>({name:'外部群',memberIds:[ME,'guest'],external:true});
 const q=msg('@_user_1 修订：更新本人方案');await s.core.handleMessage(q);
 assert.equal(s.sent[0].task.mode,'revise');assert.equal(s.store.getTask(q.eventId)?.status,'processing');
 await s.core.handleDaemonMessage(ME,{type:'result',task_id:q.eventId,tool:'codex',text:'修订摘要',repo_ref:{branch:'main',commit:'1234567'}});
 assert.equal(s.store.getTask(q.eventId)?.status,'done');const body=replyText(s.replies.at(-1)!.r);assert.match(body,/本群有公司以外的人/);assert.ok(body.indexOf('本群有公司以外的人')<body.indexOf('修订摘要'));
});

test('v0.7.1 群边界读取一直失败，本人问答与修订仍完成，别人提问仍转待办',async()=>{
 const s=setup({online:[ME,WANG]});s.bind(ME,'我',HASH_ME);s.bind(WANG,'小王',HASH_WANG);s.feishu.audience=async()=>{throw Error('unavailable');};
 for(const text of ['@_user_1 读资料','@_user_1 修订：更新方案']){
  const q=msg(text);await s.core.handleMessage(q);assert.equal(s.store.getTask(q.eventId)?.status,'processing');
  await s.core.handleDaemonMessage(ME,{type:'result',task_id:q.eventId,tool:'codex',text:'正常完成',repo_ref:{branch:'main',commit:'1234567'}});assert.equal(s.store.getTask(q.eventId)?.status,'done');
 }
 const other=msg('@_user_1 @_user_2 问同事');await s.core.handleMessage(other);assert.equal(s.store.getTask(other.eventId)?.status,'pending');assert.equal(s.sent.length,2);
});

test('v0.7.1 本人等待结果时群变外部仍回帖，并补外部群提醒',async()=>{
 const s=setup({online:[ME]});s.bind(ME,'我',HASH_ME);let external=false;s.feishu.audience=async()=>({name:'群',memberIds:[ME],external});
 const q=msg('@_user_1 问自己');await s.core.handleMessage(q);external=true;
 await s.core.handleDaemonMessage(ME,{type:'result',task_id:q.eventId,tool:'codex',text:'本人答案',repo_ref:{branch:'main',commit:'1234567'}});
 assert.equal(s.store.getTask(q.eventId)?.status,'done');assert.match(replyText(s.replies.at(-1)!.r),/本群有公司以外的人/);
});
