import type { ResourceRef } from "../../shared/inbound.ts";
import type { AttachmentData } from "../../shared/attachments.ts";
/**
 * 飞书：事件验签与解密、开放平台接口。只用 Web 标准接口（fetch、WebCrypto），Workers 与 Node 都能跑。
 * 接口与字段以飞书官方文档和 M1 实测为准。
 */
import type { FeishuReply, ThreadMessage } from "../../shared/messages.ts";
import { toIncoming, type FeishuApi, type IncomingFeishuMessage } from "./core.ts";

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
  encryptKey?: string; // 未开启加密时为空
  verificationToken: string;
}

const enc = new TextEncoder();

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

/** 解密 {"encrypt": "..."}：AES-256-CBC，密钥 = SHA256(EncryptKey)，前 16 字节为 IV */
export async function decryptEvent(encrypt: string, encryptKey: string): Promise<unknown> {
  const keyBytes = await crypto.subtle.digest("SHA-256", enc.encode(encryptKey));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
  const data = b64ToBytes(encrypt);
  const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv: data.slice(0, 16) }, key, data.slice(16));
  return JSON.parse(new TextDecoder().decode(plain));
}

export type ParsedCallback =
  | { kind: "challenge"; challenge: string }
  | { kind: "event"; event: unknown }
  | { kind: "reject"; reason: string };

/**
 * 处理一次事件回调的原始请求体：验签（开启加密时）、解密、校验 Verification Token。
 * headers 用小写键名。
 */
export async function parseCallback(
  rawBody: string,
  headers: Record<string, string | undefined>,
  cred: FeishuCredentials,
): Promise<ParsedCallback> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { kind: "reject", reason: "bad_json" };
  }

  if (cred.encryptKey) {
    if (typeof body.encrypt !== "string") return { kind: "reject", reason: "not_encrypted" };
    const ts = headers["x-lark-request-timestamp"];
    const nonce = headers["x-lark-request-nonce"];
    const sig = headers["x-lark-signature"];
    // 地址验证请求不带签名头；事件推送带签名头时必须校验通过
    if (sig) {
      const expect = await sha256Hex(`${ts ?? ""}${nonce ?? ""}${cred.encryptKey}${rawBody}`);
      if (expect !== sig) return { kind: "reject", reason: "bad_signature" };
    }
    try {
      body = (await decryptEvent(body.encrypt, cred.encryptKey)) as Record<string, unknown>;
    } catch {
      return { kind: "reject", reason: "decrypt_failed" };
    }
  }

  if (body.type === "url_verification") {
    if (body.token !== cred.verificationToken) return { kind: "reject", reason: "bad_token" };
    return { kind: "challenge", challenge: String(body.challenge ?? "") };
  }
  const header = body.header as { token?: string } | undefined;
  if (header?.token !== cred.verificationToken) return { kind: "reject", reason: "bad_token" };
  return { kind: "event", event: body };
}

// ───── 开放平台接口 ─────

export class FeishuClient implements FeishuApi {
  private token?: { value: string; expiresAt: number };
  private names?: { map: Map<string, string>; at: number;chatId:string };
  private botId?: string;

  private cred: FeishuCredentials;
  private chatId: string;
  private base: string;
  private fetchFn: typeof fetch;

  constructor(cred: FeishuCredentials, chatId: string, base = "https://open.feishu.cn", fetchFn: typeof fetch = (...a) => fetch(...a)) {
    this.cred = cred;
    this.chatId = chatId;
    this.base = base;
    this.fetchFn = fetchFn;
  }

  private async tenantToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const r = await this.fetchFn(`${this.base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: this.cred.appId, app_secret: this.cred.appSecret }),
    });
    const j = (await r.json()) as { code: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (j.code !== 0 || !j.tenant_access_token) throw new Error(`feishu_token_${j.code}`);
    this.token = { value: j.tenant_access_token, expiresAt: Date.now() + (j.expire ?? 3600) * 1000 };
    return this.token.value;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.fetchFn(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await this.tenantToken()}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({ code: -1 }))) as { code: number; data?: T };
    // 只抛出错误码，不带响应正文
    if (j.code !== 0) throw new Error(`feishu_${path.split("?")[0].split("/").slice(3, 5).join("_")}_${j.code}`);
    return j.data as T;
  }

  async botOpenId(): Promise<string> {
    if (this.botId) return this.botId;
    // 该接口返回 { code, bot: { open_id } }，不在 data 里
    const r = await this.fetchFn(`${this.base}/open-apis/bot/v3/info`, {
      headers: { authorization: `Bearer ${await this.tenantToken()}` },
    });
    const j = (await r.json()) as { code: number; bot?: { open_id?: string } };
    if (j.code !== 0 || !j.bot?.open_id) throw new Error(`feishu_bot_info_${j.code}`);
    return (this.botId = j.bot.open_id);
  }

  async reply(messageId: string, r: FeishuReply): Promise<string | void> {
    const sent = await this.call<{message_id?: string}>("POST", `/open-apis/im/v1/messages/${messageId}/reply`, {
      msg_type: r.msg_type,
      content: JSON.stringify(r.content),
    });
    return sent?.message_id;
  }

  async upload(a: AttachmentData): Promise<string> {
    const form = new FormData();
    if(a.kind === 'image') { form.set('image_type','message'); form.set('image',new File([a.bytes],a.name,{type:a.mime})); }
    else {
      const ext=a.name.split('.').at(-1)?.toLowerCase()??'';
      form.set('file_type',({pdf:'pdf',doc:'doc',docx:'doc',xls:'xls',xlsx:'xls',ppt:'ppt',pptx:'ppt',mp4:'mp4',opus:'opus'} as Record<string,string>)[ext]??'stream');
      form.set('file_name',a.name); form.set('file',new File([a.bytes],a.name,{type:a.mime}));
    }
    const r=await this.fetchFn(`${this.base}/open-apis/im/v1/${a.kind==='image'?'images':'files'}`,{method:'POST',headers:{authorization:`Bearer ${await this.tenantToken()}`},body:form});
    const j=await r.json().catch(()=>({code:-1})) as {code:number;data?:{image_key?:string;file_key?:string}};
    const key=a.kind==='image'?j.data?.image_key:j.data?.file_key;
    if(j.code!==0||!key) throw new Error(`feishu_upload_${j.code}`);
    return key;
  }

  async replyFile(messageId: string, fileKey: string): Promise<string | void> {
    return this.reply(messageId,{msg_type:'file',content:{file_key:fileKey}});
  }

  async addReaction(messageId: string, emojiType: string): Promise<void> {
    await this.call("POST", `/open-apis/im/v1/messages/${messageId}/reactions`, {
      reaction_type: { emoji_type: emojiType },
    });
  }

  /** 用群成员列表取显示名（只需群权限，不需要通讯录权限），缓存 10 分钟 */
  async userName(openId: string,chatId=this.chatId): Promise<string | undefined> {
    if (!this.names || this.names.chatId!==chatId || Date.now() - this.names.at > 10 * 60_000 || !this.names.map.has(openId)) {
      const map = new Map<string, string>();
      let pageToken = "";
      for (let i = 0; i < 10; i++) {
        const d = await this.call<{ items?: { member_id: string; name: string }[]; has_more?: boolean; page_token?: string }>(
          "GET",
          `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?member_id_type=open_id&page_size=100${pageToken ? `&page_token=${pageToken}` : ""}`,
        );
        for (const it of d.items ?? []) map.set(it.member_id, it.name);
        if (!d.has_more || !d.page_token) break;
        pageToken = d.page_token;
      }
      this.names = { map, at: Date.now(),chatId };
    }
    return this.names.map.get(openId);
  }

  /** 群成员安全判断实时查询；只缓存显示名，不复用成员核对结果。 */
  async audience(chatId:string):Promise<{name:string;memberIds:string[];external:boolean}> {
    const info=await this.call<{name:string;chat_mode:string;external?:boolean}>("GET",`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    if(!["group","topic"].includes(info.chat_mode))throw new Error("unsupported_chat_mode");
    if(typeof info.external!=='boolean')throw new Error('chat_boundary_unknown');
    const map=new Map<string,string>();let page='';
    for(let i=0;i<50;i++) {
      const d=await this.call<{items?:{member_id:string;name:string}[];has_more?:boolean;page_token?:string}>("GET",`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?member_id_type=open_id&page_size=100${page?'&page_token='+encodeURIComponent(page):''}`);
      for(const x of d.items??[])map.set(x.member_id,x.name);
      if(!d.has_more){this.names={map,at:Date.now(),chatId};return {name:info.name,memberIds:[...map.keys()],external:info.external};}
      if(!d.page_token)break;page=d.page_token;
    }
    throw new Error("members_incomplete");
  }

  async sendText(chatId:string,text:string):Promise<void> {
    await this.call("POST","/open-apis/im/v1/messages?receive_id_type=chat_id",{receive_id:chatId,msg_type:"text",content:JSON.stringify({text})});
  }

  async message(messageId: string): Promise<IncomingFeishuMessage> {
    const data = await this.call<{ items?: { message_id: string; chat_id: string; root_id?: string; thread_id?: string;
      msg_type: string; body?: { content?: string }; mentions?: { key: string; id: string; name: string }[];
      sender?: { id: string; sender_type: string } }[] }>("GET", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`);
    const m = data.items?.[0];
    if (!m) throw new Error("feishu_message_missing");
    const parsed = toIncoming({ header: { event_id: messageId, event_type: "im.message.receive_v1" }, event: {
      sender: { sender_id: { open_id: m.sender?.id }, sender_type: m.sender?.sender_type },
      message: { ...m, message_type: m.msg_type, content: m.body?.content,
        mentions: m.mentions?.map(x => ({ ...x, id: { open_id: x.id } })) },
    } });
    if (!parsed || !parsed.text.trim()) throw new Error("feishu_message_unreadable");
    // 待办展示保留 @ 的人名，不把飞书占位符留给本地会话猜测。
    for (const mention of parsed.mentions) parsed.text = parsed.text.replaceAll(mention.key, "@" + mention.name);
    return parsed;
  }

  /** 话题取最近 limit 条；普通群取本群最近 20 条，均按时间正序。 */
  async thread(msg: IncomingFeishuMessage, limit: number): Promise<ThreadMessage[]> {
    const d = await this.call<{
      items?: { message_id: string; msg_type: string; body?: { content?: string }; sender?: { id?: string; sender_type?: string } }[];
    }>(
      "GET",
      `/open-apis/im/v1/messages?container_id_type=${msg.threadId?"thread":"chat"}&container_id=${encodeURIComponent(msg.threadId??msg.chatId)}&sort_type=ByCreateTimeDesc&page_size=${msg.threadId?Math.min(limit,50):20}`,
    );
    const items = (d.items ?? []).filter((m) => m.message_id !== msg.messageId).reverse();
    const out: ThreadMessage[] = [];
    for (const m of items) {
      const isAgent = m.sender?.sender_type === "app";
      const name = isAgent ? (cardTitle(m.body?.content) ?? "Quorum") : ((await this.userName(m.sender?.id ?? "",msg.chatId).catch(() => undefined)) ?? "成员");
      out.push({ messageId: m.message_id, senderName: name, isAgent, text: messageText(m.msg_type, m.body?.content) });
    }
    return out;
  }

  /** 只从提问原消息与同话题最近 50 条发现附件；提问自身优先，其余由近到远。 */
  async resourceRefs(msg: IncomingFeishuMessage): Promise<ResourceRef[]> {
    type Raw={message_id:string;thread_id?:string;chat_id?:string;msg_type:string;body?:{content?:string}};
    const original=await this.call<{items?:Raw[]}>("GET",`/open-apis/im/v1/messages/${encodeURIComponent(msg.messageId)}`);
    const first=original.items?.[0];
    if(!first || first.chat_id!==msg.chatId)throw new Error('resource_wrong_chat');
    const recent=await this.call<{items?:Raw[]}>("GET",`/open-apis/im/v1/messages?container_id_type=${msg.threadId?"thread":"chat"}&container_id=${encodeURIComponent(msg.threadId??msg.chatId)}&sort_type=ByCreateTimeDesc&page_size=${msg.threadId?50:20}`);
    const refs:ResourceRef[]=[];
    for(const m of [first,...(recent.items??[]).filter(m=>m.message_id!==msg.messageId)]) {
      if(m.chat_id && m.chat_id!==msg.chatId)continue;
      if(msg.threadId && m.thread_id && m.thread_id!==msg.threadId)continue;
      refs.push(...extractResources(m.message_id,m.msg_type,m.body?.content));
    }
    return refs;
  }

  /** 官方消息资源接口，支持他人发送的图片/富文本图片与文件；只向固定飞书域请求。 */
  async downloadResource(ref: ResourceRef,maxBytes:number):Promise<Uint8Array<ArrayBuffer>> {
    if(maxBytes<=0)throw new Error('resource_size_limit');
    const r=await this.fetchFn(`${this.base}/open-apis/im/v1/messages/${encodeURIComponent(ref.messageId)}/resources/${encodeURIComponent(ref.key)}?type=${ref.type}`,{
      headers:{authorization:`Bearer ${await this.tenantToken()}`},signal:AbortSignal.timeout(30000),redirect:'manual'});
    if(!r.ok||r.headers.get('content-type')?.includes('application/json'))throw new Error('resource_download_failed');
    if(Number(r.headers.get('content-length'))>maxBytes){await r.body?.cancel();throw new Error('resource_size_limit');}
    const reader=r.body?.getReader();if(!reader)throw new Error('resource_download_failed');
    const parts:Uint8Array[]=[];let size=0;
    try {while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>maxBytes)throw new Error('resource_size_limit');parts.push(value);}}
    catch(e){await reader.cancel().catch(()=>{});throw e;}
    const bytes=new Uint8Array(size);let at=0;for(const part of parts){bytes.set(part,at);at+=part.length;}
    return bytes;
  }

  /** 帖子链接的格式待 M1 实测；P0 先不提供 */
  async threadUrl(msg: IncomingFeishuMessage): Promise<string | undefined> {
    // 与飞书官方 CLI 的 assembleMessageAppLink 使用同一协议；位置来自消息接口，不猜编号。
    const data = await this.call<{ items?: { chat_id?: string; thread_id?: string; message_position?: string; thread_message_position?: string }[] }>(
      "GET", `/open-apis/im/v1/messages/${encodeURIComponent(msg.messageId)}`,
    );
    const item = data.items?.[0];
    if (!item) return undefined;
    const thread = item.thread_id ?? msg.threadId;
    const chat = item.chat_id ?? msg.chatId;
    if (thread && /^\d+$/.test(item.thread_message_position ?? "")) {
      const query = new URLSearchParams({ openthreadid: thread, openchatid: chat, open_thread_id: thread,
        open_chat_id: chat, thread_position: item.thread_message_position! });
      return `https://applink.feishu.cn/client/thread/open?${query}`;
    }
    if (/^\d+$/.test(item.message_position ?? ""))
      return `https://applink.feishu.cn/client/chat/open?${new URLSearchParams({ openChatId: chat, position: item.message_position! })}`;
    return undefined;
  }
}

/** 从消息 content 里取可读文本；非文本消息给占位 */
export function cardTitle(content?: string): string | undefined {
  try {
    const card = JSON.parse(content ?? "");
    // 发送时为 header.title，飞书消息回读会展开为顶层 title。
    const title = typeof card.title === "string" ? card.title : card.header?.title?.content;
    return typeof title === "string" && title.trim() ? title.trim().slice(0, 120) : undefined;
  } catch { return undefined; }
}

export function messageText(type: string, content?: string): string {
  if (!content) return "[空消息]";
  try {
    const c = JSON.parse(content);
    if (type === "text") return String(c.text ?? "").replace(/@_user_\d+/g, "@").trim();
    if (type === "post") {
      const post = c.content ?? c.zh_cn?.content ?? [];
      const title = c.title ? `${c.title}\n` : "";
      return (
        title +
        (post as { tag: string; text?: string }[][])
          .map((line) => line.map((n) => n.text ?? "").join(""))
          .join("\n")
      ).trim();
    }
    if (type === "interactive") {
      // 机器人自己的卡片：尽量取出 markdown 正文
      const els = (c.elements ?? []) as unknown[];
      const flat = JSON.stringify(els).match(/"(?:content|text)":"((?:[^"\\]|\\.)*)"/g) ?? [];
      const body = flat.map((s) => JSON.parse(`{${s}}`)).map((o) => Object.values(o)[0]).join("\n");
      return [cardTitle(content), body].filter(Boolean).join("\n").slice(0, 4000) || "[卡片]";
    }
  } catch {
    /* 落到占位 */
  }
  return `[${type} 消息]`;
}

/** 只识别消息内真实资源字段，不沿链接抓网页；去重限于同一条消息。 */
export function extractResources(messageId:string,type:string,content?:string):ResourceRef[] {
  const out:ResourceRef[]=[];let c:any;try{c=JSON.parse(content??'');}catch{return out;}
  const add=(key:unknown,kind:'image'|'file',name?:unknown)=>{
    if(typeof key!=='string'||!key||key.length>512||out.some(x=>x.key===key))return;
    const safe=typeof name==='string'?name.replace(/[\\/\x00-\x1f\x7f]/g,'_').slice(0,180):'';
    out.push({messageId,key,type:kind,name:safe||(kind==='image'?'image.png':'attachment.bin')});
  };
  if(type==='image')add(c.image_key,'image');
  if(type==='file')add(c.file_key,'file',c.file_name);
  if(type==='post'||type==='interactive') {
    const walk=(x:any,depth=0)=>{if(depth>15||!x||typeof x!=='object')return;
      if(x.image_key||x.img_key)add(x.image_key??x.img_key,'image');
      for(const v of Object.values(x))if(typeof v==='object')walk(v,depth+1);
    };walk(c);
  }
  return out;
}
