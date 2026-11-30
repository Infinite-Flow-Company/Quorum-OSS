/**
 * D 组本地端到端检查：真 workerd / SQLite / WebSocket / CLI + 合成飞书。
 * 用法：npm run smoke:discussion；加 :harness 验证 Codex、Claude 的同一会话多轮处理。
 * 测试配置、凭据和状态均在临时目录，不覆盖 server/.dev.vars 或本人配置。
 */
import { checkHarnesses } from "./discussion-harness.ts";
import WebSocket from "ws";
import { createHash } from "node:crypto";
import { parse } from "smol-toml";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const ROOT = new URL("..", import.meta.url).pathname;
const WORKER_PORT = 8797;
const SPACE = "smoke";
const BOT = "ou_bot", ME = "ou_me", WANG = "ou_wang";
const WANG_TOKEN="synthetic-wang-token";
const WANG_HASH=createHash('sha256').update(WANG_TOKEN).digest('hex');

const originalMessages = new Map<string, any>();
let threadRevision = 1;
const fakeMembers=new Set([ME]);
let inboundThread:any[]=[];
let groupAChanged=false;
let outExternal=true;
const inboundBytes=Buffer.from([137,80,78,71,13,10,26,10]);
const uploads:string[]=[];let failUploadAt=-1,fileReplyCount=0,failFileReplyAt=-1;
// ───── 假飞书 ─────
const replies: { messageId: string; msg_type: string; content: string; replyId?:string }[] = [];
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
  if(url.endsWith('/images')||url.endsWith('/files')) {
    uploads.push(url.endsWith('/images')?'image':'file');
    if(uploads.length===failUploadAt)return send({code:999});
    return send({code:0,data:url.endsWith('/images')?{image_key:'image_'+uploads.length}:{file_key:'file_'+uploads.length}});
  }
  if(/\/(a|b)-file\/resources\//.test(url)){res.end(url.includes('/a-file/')?'A-only-attachment':'B-only-attachment');return;}
  if(url.includes('/resources/')) {res.setHeader('content-type','application/octet-stream');res.end(url.includes('in-image')?inboundBytes:Buffer.from('synthetic document'));return;}
  let m = url.match(/\/messages\/([^/]+)\/reply/);
  if (m) {
    const b = JSON.parse(body);
    if(b.msg_type==='file'&&++fileReplyCount===failFileReplyAt)return send({code:999});
    const replyId='reply_'+(replies.length+1);
    replies.push({ messageId: m[1], msg_type: b.msg_type, content: b.content,replyId });
    return send({ code: 0, data: {message_id:replyId} });
  }
  m = url.match(/\/messages\/([^/]+)\/reactions/);
  if (m) {
    reactions.push(m[1]);
    return send({ code: 0, data: {} });
  }
  if(/^\/open-apis\/im\/v1\/chats\/[^/?]+$/.test(url))return send({code:0,data:{name:'合成测试群 '+url.split('/').at(-1),chat_mode:'group',external:(url.includes('oc_out')&&outExternal)||(url.includes('oc_a')&&groupAChanged)}});
  if(url.startsWith('/open-apis/im/v1/messages?receive_id_type='))return send({code:0,data:{}});
  if (url.includes("/members")) return send({ code: 0, data: { items: [...fakeMembers,...(url.includes('oc_out')||(url.includes('oc_a/')&&groupAChanged)?['ou_guest']:[])].map(id=>({member_id:id,name:id===ME?"测试员":"小王"})), has_more: false } });
  if(url.includes('container_id_type=chat')){
    const chat=new URL(url,FAKE).searchParams.get('container_id');
    return send({code:0,data:{items:[{message_id:chat==='oc_a'?'a-file':'b-file',chat_id:chat,msg_type:'file',body:{content:JSON.stringify({file_key:'key',file_name:chat==='oc_a'?'A.txt':'B.txt'})}},{message_id:chat+'-root',chat_id:chat,msg_type:'text',body:{content:JSON.stringify({text:'本群上下文-'+chat})},sender:{id:ME,sender_type:'user'}}]}});
  }
  if (url.includes("container_id_type=thread"))
    return send({ code: 0, data: { items: [...inboundThread,{ message_id: `omx${threadRevision}`, msg_type: "text", body: { content: JSON.stringify({ text: "根帖" }) }, sender: { id: WANG, sender_type: "user" } }] } });
  const original = url.match(/\/messages\/([^/?]+)$/);
  if (original) return send({ code: 0, data: { items: [originalMessages.get(original[1])] } });
  send({ code: 404 });
});
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
const FAKE = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

// ───── wrangler dev ─────
const tmp = mkdtempSync(join(tmpdir(), "quorum-smoke-"));
const persist = join(tmp, "state");
const spaces = { [SPACE]: { chat_id: "oc_1", repo_url: "https://github.com/acme/quorum", app_id: "a", app_secret: "s", verification_token: "vt" } };
const testConfig = join(tmp, "wrangler.json");
writeFileSync(testConfig, JSON.stringify({ name: "quorum-discussion-test", main: join(ROOT, "server/src/worker.ts"),
  compatibility_date: "2026-11-01", compatibility_flags: ["nodejs_compat"],
  vars: { SPACES: JSON.stringify(spaces), FEISHU_BASE: FAKE },
  durable_objects: { bindings: [{ name: "SPACE_DO", class_name: "SpaceDO" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["SpaceDO"] }] }));

const procs: ChildProcess[] = [];
const wr = spawn("npx", ["wrangler", "dev", "--config", testConfig, "--port", String(WORKER_PORT), "--ip", "127.0.0.1", "--persist-to", persist], {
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
async function post(text: string, opts: { sender?: string; mentions?: [string, string][]; eventId?: string;chatId?:string;ordinary?:boolean;parentId?:string } = {}) {
  if(opts.sender===WANG)fakeMembers.add(WANG);
  const eventId = opts.eventId ?? `ev_${++evN}`;
  const messageId = `om_${eventId}`;
  const mentions = (opts.mentions ?? [["@_user_1", BOT]]).map(([key, id]) => ({ key, id: { open_id: id }, name: id === BOT ? "Quorum" : id === ME ? "测试员" : "小王" }));
  const body = {
    schema: "2.0",
    header: { event_id: eventId, event_type: "im.message.receive_v1", token: "vt" },
    event: {
      sender: { sender_id: { open_id: opts.sender ?? ME }, sender_type: "user" },
      message: { message_id: messageId, chat_id: opts.chatId??"oc_1",parent_id:opts.parentId, ...(opts.ordinary?{}:{thread_id:"omt_1"}), message_type: "text", content: JSON.stringify({ text }), mentions },
    },
  };
  originalMessages.set(messageId, { message_id: messageId, chat_id: opts.chatId??"oc_1", ...(opts.ordinary?{}:{thread_id:"omt_1"}), msg_type: "text",
    body: { content: JSON.stringify({ text }) }, sender: { id: opts.sender ?? ME, sender_type: "user" },
    mentions: mentions.map(m => ({ key: m.key, id: m.id.open_id, name: m.name })) });
  const r = await fetch(`${BASE}/feishu/events/${SPACE}`, { method: "POST", body: JSON.stringify(body) });
  return { status: r.status, messageId, eventId };
}
const repliesTo = (id: string) => replies.filter((r) => r.messageId === id);

function daemon(args: string[]) {
  return spawn("node", [join(ROOT, "daemon/src/cli.ts"), ...args], {
    cwd: tmp,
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

  // 离线的已绑定拥有者：问题进待办，用真正 CLI 在仓库外处理。
  const pending = await post("@_user_1 @_user_2 请本人决定", { sender: WANG, mentions: [["@_user_1", BOT], ["@_user_2", ME]] });
  await until(() => repliesTo(pending.messageId).length > 0, "离线转交");
  check("离线进待办", /问题已转给/.test(repliesTo(pending.messageId)[0].content));
  async function cli(args: string[]) {
    const child = daemon(args); let out = "";
    child.stdout!.on("data", d => out += d); child.stderr!.on("data", d => out += d);
    const code = await new Promise<number | null>(resolve => child.on("exit", resolve));
    return { code, out };
  }
  const list = await cli(["inbox"]);
  check("CLI 列出待办并附内容确认说明", list.code === 0 && list.out.includes(pending.eventId) && list.out.includes("发送这条"));
  const opened = await cli(["inbox", pending.eventId]);
  check("按 ID 从飞书取问题与话题", opened.code === 0 && opened.out.includes("请本人决定") && opened.out.includes("根帖"));
  const draft = join(tmp, "reply.txt"); writeFileSync(draft, "经讨论，暂缓执行。合成验收回复。");
  const preview = await cli(["reply", pending.eventId, "--file", draft]);
  check("无内容确认只展示草稿", preview.code === 0 && preview.out.includes("尚未发送") && repliesTo(pending.messageId).length === 1);
  threadRevision++;
  const stale = await cli(["reply", pending.eventId, "--file", draft, "--confirm"]);
  check("话题新增消息阻止旧回复", stale.code !== 0 && stale.out.includes("已有变化") && repliesTo(pending.messageId).length === 1);
  await cli(["inbox", pending.eventId]);
  await cli(["reply", pending.eventId, "--file", draft]); // 看过新话题后重新展示并确认同一正文
  const answered = await cli(["reply", pending.eventId, "--file", draft, "--confirm", "--tool", "codex"]);
  check("确认后回原帖且标本人确认", answered.code === 0 && /经本人确认/.test(repliesTo(pending.messageId)[1]?.content ?? ""));
  const repeated = await cli(["reply", pending.eventId, "--file", draft, "--confirm"]);
  check("重复回帖被拒", repeated.code !== 0 && repliesTo(pending.messageId).length === 2);
  const cfg = parse(readFileSync(join(tmp, "home/config.toml"), "utf8"));
  const headers = { authorization: `Bearer ${cfg.token}` };
  check("无凭证不能查看待办", (await fetch(`${BASE}/spaces/${SPACE}/inbox`)).status === 401);
  const other = await post("@_user_1 @_user_2 再问一个问题", { sender: WANG, mentions: [["@_user_1", BOT], ["@_user_2", ME]] });
  await until(() => repliesTo(other.messageId).length > 0, "第二条转交");
  await cli(["inbox", other.eventId]);
  const declined = await cli(["decline", other.eventId, "暂时无法参与", "--confirm"]);
  check("婉拒回原帖", declined.code === 0 && /暂不回复/.test(repliesTo(other.messageId)[1]?.content ?? ""));
  // F1：真实 CLI multipart -> Worker -> DO -> 假飞书上传与回帖。
  const picture=join(tmp,'生成图.png'),pdf=join(tmp,'方案.pdf');
  writeFileSync(picture,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=','base64'));
  const pdfBody='%PDF-1.4\n合成 PDF 传输测试';writeFileSync(pdf,pdfBody);
  const attachArgs=['--file',draft,'--attach',picture,'--attach',pdf,'--tool','codex'];
  async function attachmentPending(){
    const p=await post('@_user_1 @_user_2 F1 附件验收',{sender:WANG,mentions:[['@_user_1',BOT],['@_user_2',ME]]});
    await until(()=>repliesTo(p.messageId).length>0,'附件待办');await cli(['inbox',p.eventId]);return p;
  }
  const ap=await attachmentPending();
  const apPreview=await cli(['reply',ap.eventId,...attachArgs]);
  check('附件预览列出名称与大小，未提前上传',apPreview.code===0&&apPreview.out.includes('生成图.png')&&apPreview.out.includes('字节')&&uploads.length===0);
  writeFileSync(pdf,pdfBody+'变化');
  const changedFile=await cli(['reply',ap.eventId,...attachArgs,'--confirm']);
  check('确认后附件变化拒发，未发生上传',changedFile.code!==0&&changedFile.out.includes('预览不一致')&&uploads.length===0);
  writeFileSync(pdf,pdfBody);
  const withoutAttach=await cli(['reply',ap.eventId,'--file',draft,'--confirm']);
  check('确认时漏掉已预览附件不会发送正文',withoutAttach.code!==0&&repliesTo(ap.messageId).length===1);
  const apSent=await cli(['reply',ap.eventId,...attachArgs,'--confirm']);
  const attachmentReplies=repliesTo(ap.messageId);
  check('图片 PDF 实际经过 multipart 上传，卡片与文件均回复原消息',apSent.code===0&&uploads.length===2&&attachmentReplies.length===3&&/image_/.test(attachmentReplies[1].content)&&attachmentReplies[2].msg_type==='file',apSent.out);
  const sensitive=join(tmp,'.env');writeFileSync(sensitive,'EXAMPLE=x');
  const privateResult=await cli(['reply',ap.eventId,'--file',draft,'--attach',sensitive]);
  check('敏感附件在本地拒绝',privateResult.code!==0&&privateResult.out.includes('private_attachment'));
  const six=await cli(['reply',ap.eventId,'--file',draft,...Array(6).fill(['--attach',pdf]).flat()]);
  check('超过五个附件拒绝',six.code!==0&&six.out.includes('too_many'));
  const large=join(tmp,'large.bin');writeFileSync(large,Buffer.alloc(20*1024*1024));
  const overTotal=await cli(['reply',ap.eventId,'--file',draft,'--attach',large,'--attach',pdf]);
  check('合计超过20MB在读取与上传前拒绝',overTotal.code!==0&&overTotal.out.includes('total_limit'));
  const imageLarge=join(tmp,'large.png');writeFileSync(imageLarge,Buffer.alloc(11*1024*1024));
  const overImage=await cli(['reply',ap.eventId,'--file',draft,'--attach',imageLarge]);
  check('图片超过单个上限拒绝',overImage.code!==0&&overImage.out.includes('size_limit'));
  const upFail=await attachmentPending();await cli(['reply',upFail.eventId,...attachArgs]);failUploadAt=uploads.length+2;
  const failedUpload=await cli(['reply',upFail.eventId,...attachArgs,'--confirm']);
  check('上传中途失败没有发卡片，报告未发状态',failedUpload.code!==0&&repliesTo(upFail.messageId).length===1&&failedUpload.out.includes('not_sent'));
  const partial=await attachmentPending(),file2=join(tmp,'b.txt');writeFileSync(file2,'第二个文件');
  const fileArgs=['--file',draft,'--attach',pdf,'--attach',file2];
  await cli(['reply',partial.eventId,...fileArgs]);failFileReplyAt=fileReplyCount+2;
  const partialResult=await cli(['reply',partial.eventId,...fileArgs,'--confirm']);
  check('部分文件发送失败报告已发与未知，不伪报成功',partialResult.code!==0&&repliesTo(partial.messageId).length===3&&partialResult.out.includes('unknown')&&partialResult.out.includes('sent'));
  const beforeRepeat=uploads.length;await cli(['reply',partial.eventId,...fileArgs,'--confirm']);
  check('部分成功后拒绝整条重发，不重新上传',uploads.length===beforeRepeat&&repliesTo(partial.messageId).length===3);
  // 小王先作为纯提问者验证过非成员待办；现绑定为成员，继续验证全成员自动答。
  const addWang=await post('@_user_1 添加成员 @_user_2',{mentions:[['@_user_1',BOT],['@_user_2',WANG]]});
  await until(()=>repliesTo(addWang.messageId).length>0,'先添加小王再绑定');
  await fetch(`${BASE}/spaces/${SPACE}/pairing`,{method:'POST',body:JSON.stringify({code:'WANG0001',token_hash:WANG_HASH})});
  const bindWang=await post('@_user_1 绑定 WANG0001',{sender:WANG});
  await until(()=>repliesTo(bindWang.messageId).length>0,'小王绑定');
  // 真 WebSocket 协议、真实 SQLite 元数据序列化，模拟支持分流的新版守护进程。
  const ws = new WebSocket(`${BASE.replace("http", "ws")}/spaces/${SPACE}/daemon`, { headers });
  await new Promise<void>(resolve => ws.once("open", resolve));
  ws.send(JSON.stringify({ type: "hello", tool: "codex", auto_answer: true, triage: true,approval:true, daemon_version: "0.7" }));
  let handoff = false,taskCount=0;
  ws.on("message", data => { const t = JSON.parse(data.toString());taskCount++;
    if(t.approved){check('同意任务只读、不分流且使用新执行ID',t.mode==='read'&&t.triage===false);ws.send(JSON.stringify({type:'result',task_id:t.task_id,tool:'codex',text:'经同意后的合成答案',repo_ref:{branch:'main',commit:'abc1234'}}));return;}
    check("下发分流标志", t.triage === true);
    ws.send(JSON.stringify(handoff ? { type: "handoff", task_id: t.task_id, reason: "需本人决定" }
      : { type: "result", task_id: t.task_id, tool: "codex", text: "资料中的事实", networked:true, repo_ref: { branch: "main", commit: "abcdef1" } }));
  });
  const auto = await post("@_user_1 @_user_2 项目进展", { sender: WANG, mentions: [["@_user_1", BOT], ["@_user_2", ME]] });
  await until(() => repliesTo(auto.messageId).length > 0, "分流直接答");
  check("分流直接回答并保留联网标注", /资料中的事实/.test(repliesTo(auto.messageId)[0].content)&&/已联网/.test(repliesTo(auto.messageId)[0].content));
  handoff = true;
  const hand = await post("@_user_1 @_user_2 能否承诺", { sender: WANG, mentions: [["@_user_1", BOT], ["@_user_2", ME]] });
  await until(() => repliesTo(hand.messageId).length > 0, "分流转交");
  check("分流转待办并可读取", /已转给/.test(repliesTo(hand.messageId)[0].content) && (await cli(["inbox", hand.eventId])).code === 0);
  // 收件走真实任务鉴权与 multipart，不通过 WebSocket 传文件。
  inboundThread=[{message_id:'in-image',msg_type:'image',body:{content:JSON.stringify({image_key:'image-key'})}},
    {message_id:'in-file',msg_type:'file',body:{content:JSON.stringify({file_key:'file-key',file_name:'input.pdf'})}}];
  const incoming=await cli(['inbox',hand.eventId]);
  check('打开待办下载同话题图片和PDF，输出来源与本地路径',incoming.code===0&&incoming.out.includes('来源消息 in-image')&&incoming.out.includes('input.pdf')&&incoming.out.includes('已附上'),incoming.out);
  const resourceURL=`${BASE}/spaces/${SPACE}/inbox/${hand.eventId}/attachments`;
  check('资源端点拒绝未鉴权读取',(await fetch(resourceURL)).status===401);
  const resourceResponse=await fetch(resourceURL,{headers});const form=await resourceResponse.formData();
  check('资源端点返回两份真实二进制，不持久化文件',form.getAll('files').length===2&&await (form.getAll('files')[1] as File).text()==='synthetic document');
  inboundThread[1].body.content=JSON.stringify({file_key:'changed-key',file_name:'input.pdf'});
  const edited=await cli(['reply',hand.eventId,'--file',draft,'--confirm']);
  check('同名附件资源改变使内容确认失效',edited.code!==0&&edited.out.includes('已有变化'));
  await cli(['inbox',hand.eventId]);
  const receiptFiles=(await import('node:fs')).readdirSync(join(tmp,'home','inbox-receipts')).map(n=>JSON.parse(readFileSync(join(tmp,'home','inbox-receipts',n),'utf8')));
  const dirs=receiptFiles.map(x=>x.attachmentDir).filter(Boolean);
  const finishIncoming=await cli(['decline',hand.eventId,'合成收件验收结束','--confirm']);
  check('处理完成清理本次讨论的附件临时目录',finishIncoming.code===0&&dirs.some(d=>!(existsSync(d))));
  inboundThread=[];
  const qa=await post('@_user_1 @_user_2 群A合成问题',{sender:WANG,mentions:[['@_user_1',BOT],['@_user_2',ME]],chatId:'oc_a',ordinary:true});
  const qb=await post('@_user_1 @_user_2 群B合成问题',{sender:WANG,mentions:[['@_user_1',BOT],['@_user_2',ME]],chatId:'oc_b',ordinary:true});
  await until(()=>repliesTo(qa.messageId).length>0&&repliesTo(qb.messageId).length>0,'双群转待办');
  const ca=await cli(['inbox',qa.eventId]),cb=await cli(['inbox',qb.eventId]);
  check('真实SQLite保留双群来源，普通群上下文与目标群不串',ca.code===0&&cb.code===0&&ca.out.includes('本群上下文-oc_a')&&!ca.out.includes('本群上下文-oc_b')&&cb.out.includes('本群上下文-oc_b')&&!cb.out.includes('本群上下文-oc_a'));
  const af=await(await fetch(`${BASE}/spaces/${SPACE}/inbox/${qa.eventId}/attachments`,{headers})).formData();
  const bf=await(await fetch(`${BASE}/spaces/${SPACE}/inbox/${qb.eventId}/attachments`,{headers})).formData();
  check('两群附件只来自各自原群',await (af.getAll('files')[0] as File).text()==='A-only-attachment'&&await (bf.getAll('files')[0] as File).text()==='B-only-attachment');
  const previewA=await cli(['reply',qa.eventId,'--file',draft]);
  check('拟回正文显示具体目标群',previewA.out.includes('目标群：合成测试群 oc_a'));
  groupAChanged=true;
  const changedAudience=await cli(['reply',qa.eventId,'--file',draft,'--confirm']);
  check('确认后有非成员入群，阻止旧确认发出',changedAudience.code!==0&&changedAudience.out.includes('已有变化')&&repliesTo(qa.messageId).length===1);
  const reopenA=await cli(['inbox',qa.eventId]);check('重开待办显示含非成员',reopenA.code===0&&reopenA.out.includes('"external": true'));
  const countBefore=taskCount;
  const outsider=await post('@_user_1 @_user_2 非成员群问题',{sender:WANG,mentions:[['@_user_1',BOT],['@_user_2',ME]],chatId:'oc_out',ordinary:true});
  await until(()=>repliesTo(outsider.messageId).length>0,'非成员群直接转交');
  check('含非成员群直接转待办，不调用Agent',taskCount===countBefore&&/公司以外的人/.test(repliesTo(outsider.messageId)[0].content));
  if (process.argv.includes("--harness")) {
    const result = await checkHarnesses({ root: tmp, home: join(tmp, "home"), cli: join(ROOT, "daemon/src/cli.ts"),
      pending: async () => {
        const p = await post("@_user_1 @_user_2 请本人决定是否安排下周讨论", { sender: WANG, mentions: [["@_user_1", BOT], ["@_user_2", ME]] });
        await until(() => repliesTo(p.messageId).length > 0, "会话待办"); return p;
      }, replyCount: id => repliesTo(id).length });
    console.log(JSON.stringify({ harnessChecks: result }));
  }
  // I 组：合成身份在真实 SQLite / WS / HTTP 上验证成员与 Agent 绑定分离。
  const guest='ou_guest';
  const addGuest=await post('@_user_1 添加成员 @_user_2',{mentions:[['@_user_1',BOT],['@_user_2',guest]]});
  await until(()=>repliesTo(addGuest.messageId).length>0,'添加免安装成员');
  check('添加免安装成员提示共享范围',repliesTo(addGuest.messageId)[0].content.includes('授权目录'));
  const duplicate=await post('@_user_1 添加成员 @_user_2',{mentions:[['@_user_1',BOT],['@_user_2',guest]]});
  await until(()=>repliesTo(duplicate.messageId).length>0,'重复添加');
  check('重复添加不覆盖成员',repliesTo(duplicate.messageId)[0].content.includes('已经是成员'));
  const guestQuestion=await post('@_user_1 @_user_2 问没有 Agent 的同事',{mentions:[['@_user_1',BOT],['@_user_2',guest]]});
  await until(()=>repliesTo(guestQuestion.messageId).length>0,'无Agent提示');
  check('免安装成员被问时明确未接入Agent',repliesTo(guestQuestion.messageId)[0].content.includes('还没有接入自己的 Agent'));
  handoff=false;outExternal=false;
  const guestAsks=await post('@_user_1 @_user_2 免安装成员提问',{sender:guest,mentions:[['@_user_1',BOT],['@_user_2',ME]],chatId:'oc_out',ordinary:true});
  await until(()=>repliesTo(guestAsks.messageId).length>0,'免安装成员得到自动回答');
  check('免安装成员所在群可以自动回答',repliesTo(guestAsks.messageId)[0].content.includes('资料中的事实'));
  const forwardId=repliesTo(outsider.messageId)[0].replyId;
  const notOwner=await post('@_user_1 同意',{sender:WANG,chatId:'oc_out',ordinary:true,parentId:forwardId});
  await until(()=>repliesTo(notOwner.messageId).length>0,'非本人同意');
  check('非本人回复转交消息不能放行',repliesTo(notOwner.messageId)[0].content.includes('只有被问的本人'));
  const beforeApprove=taskCount;
  const approved=await post('@_user_1 同意',{chatId:'oc_out',ordinary:true,parentId:forwardId});
  await until(()=>repliesTo(outsider.messageId).length>=2,'本人同意后原帖回卡');
  check('SQLite保存转交消息定位，回答标经本人同意和未审阅',taskCount===beforeApprove+1&&repliesTo(outsider.messageId).at(-1)!.content.includes('经本人同意')&&repliesTo(outsider.messageId).at(-1)!.content.includes('本人未审阅内容'));
  await post('@_user_1 同意',{eventId:approved.eventId,chatId:'oc_out',ordinary:true,parentId:forwardId});
  check('同意回调重推不重复调用AI',taskCount===beforeApprove+1);
  handoff=true;
  const declineQuestion=await post('@_user_1 @_user_2 合成待婉拒问题',{sender:WANG,mentions:[['@_user_1',BOT],['@_user_2',ME]]});
  await until(()=>repliesTo(declineQuestion.messageId).length>0,'准备婉拒待办');
  const beforeDecline=taskCount;
  await post('@_user_1 婉拒 暂不对外提供',{parentId:repliesTo(declineQuestion.messageId)[0].replyId});
  await until(()=>repliesTo(declineQuestion.messageId).length>=2,'飞书婉拒原帖回复');
  check('飞书婉拒回到原问题，不再调用AI',taskCount===beforeDecline&&repliesTo(declineQuestion.messageId).at(-1)!.content.includes('暂不对外提供'));
  handoff=false;
  const connected=new WebSocket(`${BASE.replace('http','ws')}/spaces/${SPACE}/daemon`,{headers:{authorization:`Bearer ${WANG_TOKEN}`}});
  await new Promise<void>((resolve,reject)=>{connected.once('open',resolve);connected.once('error',reject);});
  connected.send(JSON.stringify({type:'hello',tool:'codex',auto_answer:true,triage:true,daemon_version:'synthetic-i1'}));
  const pong=new Promise<void>(resolve=>connected.once('message',()=>resolve()));
  connected.send('ping');await pong;
  let revokedClosed=false;connected.once('close',()=>{revokedClosed=true;});
  const removal=await post('@_user_1 移除成员 @_user_2',{mentions:[['@_user_1',BOT],['@_user_2',WANG]]});
  await until(()=>repliesTo(removal.messageId).length>0&&revokedClosed,'移除关闭已有连接').catch(e=>{throw new Error(`${e.message} (reply=${repliesTo(removal.messageId).length}, state=${connected.readyState}, closed=${revokedClosed})`);});
  check('移除立即断开旧WebSocket',revokedClosed);
  const oldHeaders={authorization:`Bearer ${WANG_TOKEN}`};
  check('移除后旧token不能读取待办',(await fetch(`${BASE}/spaces/${SPACE}/inbox`,{headers:oldHeaders})).status===401);
  let deniedStatus=0;
  await new Promise<void>((resolve,reject)=>{
    const old=new WebSocket(`${BASE.replace('http','ws')}/spaces/${SPACE}/daemon`,{headers:oldHeaders});
    old.on('unexpected-response',(_req,res)=>{deniedStatus=res.statusCode??0;res.resume();resolve();});
    old.on('open',()=>{old.close();resolve();});old.on('error',reject);
  });
  check('移除后旧token不能重连WebSocket',deniedStatus===401);
  await fetch(`${BASE}/spaces/${SPACE}/pairing`,{method:'POST',body:JSON.stringify({code:'WANG0005',token_hash:'d'.repeat(64)})});
  const rebind=await post('@_user_1 绑定 WANG0005',{sender:WANG});
  await until(()=>repliesTo(rebind.messageId).length>0,'被移除成员重绑');
  check('被移除者不能通过新配对码重新加入',repliesTo(rebind.messageId)[0].content.includes('绑定只能给已有成员'));
  const removedAsks=await post('@_user_1 @_user_2 移除后再提问',{sender:WANG,mentions:[['@_user_1',BOT],['@_user_2',ME]]});
  await until(()=>repliesTo(removedAsks.messageId).length>0,'移除后同群转待办');
  check('内部群即使含未加入Quorum的人仍自动回答',repliesTo(removedAsks.messageId)[0].content.includes('资料中的事实'));
  ws.close();
  await sleep(500);
  const offlineQuestion=await post('@_user_1 @_user_2 离线同意验收',{sender:WANG,mentions:[['@_user_1',BOT],['@_user_2',ME]]});
  await until(()=>repliesTo(offlineQuestion.messageId).length>0,'离线待办');
  const offlineApproval=await post('@_user_1 同意',{parentId:repliesTo(offlineQuestion.messageId)[0].replyId});
  await until(()=>repliesTo(offlineApproval.messageId).length>0,'离线同意提示');
  const remaining=await(await fetch(`${BASE}/spaces/${SPACE}/inbox`,{headers})).json() as any[];
  check('离线同意不排队，待办保留待本人再同意',repliesTo(offlineApproval.messageId)[0].content.includes('上线后再回复')&&remaining.some(t=>t.id===offlineQuestion.eventId));
  check("Worker 日志不含正文", !/请本人决定|合成验收回复|暂时无法参与|合成 PDF 传输测试|第二个文件|EXAMPLE=x/.test(wrLog));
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
  if(failures)console.log(wrLog.split('\n').filter(l=>l.includes('feishu.resource_failed')).join('\n'));
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}
