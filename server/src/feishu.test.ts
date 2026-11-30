import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { parseCallback, messageText, cardTitle, FeishuClient } from "./feishu.ts";

const cred = { appId: "cli_x", appSecret: "s", encryptKey: "my-encrypt-key", verificationToken: "vt" };

function encrypt(obj: unknown, key: string): string {
  const k = createHash("sha256").update(key).digest();
  const iv = randomBytes(16);
  const c = createCipheriv("aes-256-cbc", k, iv);
  return Buffer.concat([iv, c.update(JSON.stringify(obj)), c.final()]).toString("base64");
}

test("加密的地址验证", async () => {
  const body = JSON.stringify({ encrypt: encrypt({ type: "url_verification", challenge: "c1", token: "vt" }, cred.encryptKey) });
  assert.deepEqual(await parseCallback(body, {}, cred), { kind: "challenge", challenge: "c1" });
});

test("加密事件 + 签名校验", async () => {
  const event = { schema: "2.0", header: { event_id: "e", token: "vt", event_type: "im.message.receive_v1" } };
  const body = JSON.stringify({ encrypt: encrypt(event, cred.encryptKey) });
  const ts = "1700000000", nonce = "n";
  const sig = createHash("sha256").update(ts + nonce + cred.encryptKey + body).digest("hex");
  const ok = await parseCallback(body, { "x-lark-request-timestamp": ts, "x-lark-request-nonce": nonce, "x-lark-signature": sig }, cred);
  assert.equal(ok.kind, "event");
  const bad = await parseCallback(body, { "x-lark-request-timestamp": ts, "x-lark-request-nonce": nonce, "x-lark-signature": "x" }, cred);
  assert.deepEqual(bad, { kind: "reject", reason: "bad_signature" });
});

test("token 不对 / 未加密 / 未开启加密时明文", async () => {
  const event = { header: { token: "wrong" } };
  const body = JSON.stringify({ encrypt: encrypt(event, cred.encryptKey) });
  assert.deepEqual(await parseCallback(body, {}, cred), { kind: "reject", reason: "bad_token" });
  assert.deepEqual(await parseCallback(JSON.stringify({ header: { token: "vt" } }), {}, cred), { kind: "reject", reason: "not_encrypted" });
  const plain = { ...cred, encryptKey: undefined };
  assert.equal((await parseCallback(JSON.stringify({ header: { token: "vt" } }), {}, plain)).kind, "event");
});

test("messageText", () => {
  assert.equal(messageText("text", JSON.stringify({ text: "@_user_1 你好" })), "@ 你好");
  assert.equal(messageText("post", JSON.stringify({ title: "T", content: [[{ tag: "text", text: "a" }, { tag: "text", text: "b" }]] })), "T\nab");
  assert.equal(messageText("image", JSON.stringify({ image_key: "x" })), "[image 消息]");
});

test("话题上下文按卡片标题区分成员 Agent，无标题保留 Quorum", async () => {
  const card = (name: string) => JSON.stringify({ header: { title: { tag: "plain_text", content: name } }, elements: [{ tag: "markdown", content: "回答正文" }] });
  assert.equal(messageText("interactive", card("成员甲的 Agent")), "成员甲的 Agent\n回答正文");
  const fake: typeof fetch = async (input) => String(input).includes("tenant_access_token")
    ? Response.json({ code: 0, tenant_access_token: "t" })
    : Response.json({ code: 0, data: { items: [
      { message_id: "om3", msg_type: "interactive", sender: { sender_type: "app" }, body: { content: "{}" } },
      { message_id: "om2", msg_type: "interactive", sender: { sender_type: "app" }, body: { content: card("成员丙的 Agent") } },
      { message_id: "om1", msg_type: "interactive", sender: { sender_type: "app" }, body: { content: card("成员甲的 Agent") } },
    ] } });
  const c = new FeishuClient(cred, "oc_1", "https://f", fake);
  const messages = await c.thread({ threadId: "omt_1", messageId: "om-question" } as never, 50);
  assert.deepEqual(messages.map((m) => m.senderName), ["成员甲的 Agent", "成员丙的 Agent", "Quorum"]);
  assert.ok(messages.every((m) => m.isAgent));
});

test("修订来源链接使用接口返回的话题位置，不猜消息编号", async () => {
  const fake: typeof fetch = async (input) => String(input).includes("tenant_access_token")
    ? Response.json({ code: 0, tenant_access_token: "t" })
    : Response.json({ code: 0, data: { items: [{ chat_id: "oc_1", thread_id: "omt_1", thread_message_position: "17" }] } });
  const client = new FeishuClient(cred, "oc_1", "https://f", fake);
  const url = new URL((await client.threadUrl({ messageId: "om_1" } as never))!);
  assert.equal(url.pathname, "/client/thread/open");
  assert.equal(url.searchParams.get("openthreadid"), "omt_1");
  assert.equal(url.searchParams.get("thread_position"), "17");
  assert.equal(url.searchParams.get("open_chat_id"), "oc_1");
});

test("FeishuClient：取 token、回复、错误只带错误码", async () => {
  const calls: { url: string; body?: string }[] = [];
  const fake: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, body: init?.body as string | undefined });
    if (url.endsWith("/tenant_access_token/internal")) return Response.json({ code: 0, tenant_access_token: "t", expire: 7200 });
    if (url.includes("/reply")) return Response.json({ code: 0, data: {} });
    return Response.json({ code: 99991663, msg: "secret 内容不应出现" });
  };
  const c = new FeishuClient(cred, "oc_1", "https://f", fake);
  await c.reply("om1", { msg_type: "text", content: { text: "hi" } });
  const replyCall = calls.find((x) => x.url.includes("/reply"))!;
  assert.deepEqual(JSON.parse(replyCall.body!), { msg_type: "text", content: JSON.stringify({ text: "hi" }) });
  await assert.rejects(c.addReaction("om1", "OnIt"), (e: Error) => /99991663/.test(e.message) && !/secret/.test(e.message));
  assert.equal(calls.filter((x) => x.url.includes("tenant_access_token")).length, 1);
});

test("待办按消息 ID 重新读取，恢复文本和 @；删除或不可读消息不伪造正文", async () => {
  const fake: typeof fetch = async input => String(input).includes("tenant_access_token")
    ? Response.json({ code: 0, tenant_access_token: "t" })
    : Response.json({ code: 0, data: { items: [{ message_id: "om1", chat_id: "oc1", thread_id: "omt1", msg_type: "text",
      body: { content: JSON.stringify({ text: "@_user_1 请拍板" }) }, mentions: [{ key: "@_user_1", id: "ou1", name: "成员甲" }], sender: { sender_type: "user", id: "ou2" } }] } });
  const c = new FeishuClient(cred, "oc1", "https://f", fake);
  const m = await c.message("om1");
  assert.equal(m.text, "@成员甲 请拍板"); assert.equal(m.threadId, "omt1");
  const empty: typeof fetch = async input => String(input).includes("tenant_access_token")
    ? Response.json({ code: 0, tenant_access_token: "t" }) : Response.json({ code: 0, data: { items: [] } });
  await assert.rejects(new FeishuClient(cred, "oc1", "https://f", empty).message("gone"), /missing/);
});


test("真实飞书回读的顶层 title 保留 Agent 归属与确认标注", async () => {
  const content = JSON.stringify({ title: "成员甲的 Agent · 经本人确认", elements: [{ tag: "markdown", content: "确认后的正文" }] });
  assert.equal(cardTitle(content), "成员甲的 Agent · 经本人确认");
  assert.match(messageText("interactive", content), /^成员甲的 Agent · 经本人确认/);
  const fake: typeof fetch = async input => String(input).includes("tenant_access_token")
    ? Response.json({ code: 0, tenant_access_token: "t" })
    : Response.json({ code: 0, data: { items: [{ message_id: "om1", msg_type: "interactive", body: { content }, sender: { sender_type: "app" } }] } });
  const thread = await new FeishuClient(cred, "oc1", "https://f", fake).thread({ threadId: "omt1", messageId: "question" } as never, 50);
  assert.equal(thread[0].senderName, "成员甲的 Agent · 经本人确认");
});

test('飞书上传使用 multipart、图片/文件各自接口与字段，不持久化正文',async()=>{
 const {inspectAttachment}=await import('../../shared/attachments.ts');const seen:string[]=[];
 const fake:typeof fetch=async(input,init)=>{
  if(String(input).includes('tenant_access_token'))return Response.json({code:0,tenant_access_token:'t'});
  const form=init?.body as FormData;seen.push(String(input));
  assert.ok(form instanceof FormData);assert.equal(new Headers(init?.headers).has('content-type'),false);
  if(String(input).endsWith('/images')){assert.equal(form.get('image_type'),'message');assert.ok(form.get('image') instanceof File);return Response.json({code:0,data:{image_key:'image'}});}
  assert.equal(form.get('file_type'),'pdf');assert.equal(form.get('file_name'),'a.pdf');return Response.json({code:0,data:{file_key:'file'}});
 };
 const client=new FeishuClient(cred,'oc','https://f',fake);
 assert.equal(await client.upload(await inspectAttachment('a.pdf',new TextEncoder().encode('%PDF-1.7'))),'file');
 assert.equal(await client.upload(await inspectAttachment('a.png',Uint8Array.from([137,80,78,71,13,10,26,10,0]))),'image');
 assert.equal(seen.length,2);
});

test('同话题资源发现：提问内富文本优先，其余最近顺序；资源下载按消息+key固定接口',async()=>{
  const calls:string[]=[];const fetchFn=(async(input:any)=>{
    const url=String(input);calls.push(url);
    if(url.includes('/auth/'))return Response.json({code:0,tenant_access_token:'synthetic',expire:1000});
    if(url.includes('/resources/'))return new Response(new Uint8Array([1,2,3]));
    if(url.includes('container_id_type='))return Response.json({code:0,data:{items:[{message_id:'later',msg_type:'file',body:{content:JSON.stringify({file_key:'fk',file_name:'../../a.pdf'})}},{message_id:'q',msg_type:'text'}]}});
    return Response.json({code:0,data:{items:[{message_id:'q',chat_id:'chat',thread_id:'th',msg_type:'post',body:{content:JSON.stringify({zh_cn:{content:[[{tag:'img',image_key:'ik'}]]}})}}]}});
  }) as typeof fetch;
  const client=new FeishuClient(cred,'chat','https://example.invalid',fetchFn);
  const refs=await client.resourceRefs({eventId:'e',messageId:'q',chatId:'chat',threadId:'th',messageType:'post',text:'question',mentions:[],senderOpenId:'me',senderIsBot:false});
  assert.equal(refs.length,2);assert.equal(refs[0].key,'ik');assert.equal(refs[1].name,'.._.._a.pdf');
  assert.deepEqual(await client.downloadResource(refs[0],3),new Uint8Array([1,2,3]));
  assert.ok(calls.at(-1)?.endsWith('/messages/q/resources/ik?type=image'));
  await assert.rejects(client.downloadResource(refs[0],2),/resource_size_limit/);
});

test('v0.6 普通群读取本群最近20条，群成员核对每次实时查询',async()=>{
 const urls:string[]=[];let memberReads=0;
 const fetchFn=(async(input:any)=>{
  const u=String(input);urls.push(u);
  if(u.includes('/auth/'))return Response.json({code:0,tenant_access_token:'t'});
  if(u.includes('/members?')){memberReads++;return Response.json({code:0,data:{items:[{member_id:'me',name:'本人'}],has_more:false}});}
  if(u.includes('/chats/'))return Response.json({code:0,data:{name:u.includes('/B')?'B':'A',chat_mode:'group',external:false}});
  const chat=new URL(u).searchParams.get('container_id');
  return Response.json({code:0,data:{items:[{message_id:'m-'+chat,msg_type:'text',body:{content:JSON.stringify({text:'context-'+chat})},sender:{id:'me',sender_type:'user'}}]}});
 }) as typeof fetch;
 const c=new FeishuClient(cred,'legacy','https://example.invalid',fetchFn);
 await c.audience('A');await c.audience('A');assert.equal(memberReads,2);
 const m={eventId:'e',messageId:'q',chatId:'B',messageType:'text',text:'q',mentions:[],senderOpenId:'me',senderIsBot:false};
 const rows=await c.thread(m,50);assert.equal(rows[0].text,'context-B');assert.ok(urls.some(u=>u.includes('container_id_type=chat&container_id=B')&&u.includes('page_size=20')));
});

test('v0.7 群信息缺少external标记时拒绝推定内部群',async()=>{
 const fetchFn=(async(input:any)=>String(input).includes('/auth/')?Response.json({code:0,tenant_access_token:'t'}):Response.json({code:0,data:{name:'未知',chat_mode:'group'}})) as typeof fetch;
 const c=new FeishuClient(cred,'legacy','https://example.invalid',fetchFn);
 await assert.rejects(c.audience('A'),/chat_boundary_unknown/);
});
