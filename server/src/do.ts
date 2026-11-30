import {MAX_MULTIPART_BYTES, checkAttachmentCount} from "../../shared/attachments.ts";
/**
 * 空间 Durable Object：薄外壳。SQLite 存储、WebSocket（休眠 API）、alarm，业务都交给 SpaceCore。
 * 只存绑定关系与任务元数据，不存正文。
 */
import { DurableObject } from "cloudflare:workers";
import { parseDaemonMessage, type HelloMsg, type TaskMsg } from "../../shared/protocol.ts";
import { SpaceCore, InboxError, type DaemonHub, type IncomingFeishuMessage, type Member, type SpaceStore, type Task } from "./core.ts";
import { FeishuClient, sha256Hex } from "./feishu.ts";
import { spaceConfig, type Env } from "./env.ts";

interface Attachment {
  tokenHash: string;
  hello?: HelloMsg;
}

const EVENT_TTL_MS = 24 * 3600 * 1000;

export class SpaceDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private feishu?: FeishuClient; // 内存里缓存 tenant token 与成员名

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen_events (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, open_id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS pairing (code TEXT PRIMARY KEY, token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL, asker_open_id TEXT NOT NULL, member_id TEXT NOT NULL,
        mode TEXT NOT NULL, status TEXT NOT NULL, deadline INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, reason TEXT, notes TEXT
      );
      CREATE INDEX IF NOT EXISTS tasks_processing ON tasks (status, deadline);
    `);
    if (!this.sql.exec("PRAGMA table_info(tasks)").toArray().some(c => c.name === "triage")) {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN triage INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.sql.exec("PRAGMA table_info(tasks)").toArray().some(c => c.name === "chat_id")) {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN chat_id TEXT");
    }
    const taskColumns=new Set(this.sql.exec('PRAGMA table_info(tasks)').toArray().map(c=>c.name));
    for(const [name,type] of Object.entries({thread_id:'TEXT',forwarded_message_id:'TEXT',approved:'INTEGER NOT NULL DEFAULT 0',approval_audience:'TEXT'}))
      if(!taskColumns.has(name))this.sql.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
    if (!this.sql.exec("PRAGMA table_info(members)").toArray().some(c => c.name === "agent_bound")) {
      this.sql.exec("ALTER TABLE members ADD COLUMN agent_bound INTEGER NOT NULL DEFAULT 1");
    }
    if(this.sql.exec("SELECT 1 FROM members LIMIT 1").toArray().length)
      this.sql.exec("INSERT OR IGNORE INTO meta (k,v) VALUES ('members_initialized','1')");
    // 心跳：自动应答，不唤醒 DO
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ───── 入口（由 Worker 调用） ─────

  async handleMessage(spaceId: string, msg: IncomingFeishuMessage): Promise<void> {
    this.rememberSpace(spaceId);
    await this.core(spaceId).handleMessage(msg);
    await this.scheduleAlarm();
  }

  async pairing(spaceId: string, body: unknown): Promise<{ ok: boolean; error?: string }> {
    this.rememberSpace(spaceId);
    return this.core(spaceId).handlePairing(body);
  }

  /** 守护进程 WebSocket 升级 */
  async fetch(req: Request): Promise<Response> {
    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    if (!token) return new Response("unauthorized", { status: 401 });
    const hash = await sha256Hex(token);
    const parts = new URL(req.url).pathname.split("/").filter(Boolean);
    if (parts[2] === "inbox") {
      const member = this.store().getMemberByTokenHash(hash);
      if (!member) return Response.json({ error: "unauthorized" }, { status: 401 });
      this.rememberSpace(parts[1]);
      try {
        const core = this.core(parts[1]);
        if(req.method==='GET' && parts.length===5 && parts[4]==='attachments') {
          const batch=await core.inbound(member.id,parts[3]);
          const form=new FormData();form.set('items',JSON.stringify(batch.items));
          for(const f of batch.files)form.append('files',new File([f.bytes],f.name));
          return new Response(form,{headers:{'cache-control':'no-store'}});
        }
        if (req.method === "GET" && parts.length <= 4) return Response.json(await core.inbox(member.id, parts[3]));
        if (req.method === "POST" && parts.length === 4) {
          let input: unknown; const files: {name:string;bytes:Uint8Array<ArrayBuffer>}[]=[];
          if(req.headers.get('content-type')?.startsWith('multipart/form-data')) {
            let count=0;
            if(Number(req.headers.get('content-length'))>MAX_MULTIPART_BYTES) throw new InboxError('attachments_request_too_large',413);
            const stream=req.body?.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({transform(chunk,controller){count+=chunk.byteLength;if(count>MAX_MULTIPART_BYTES)controller.error(new Error('too_large'));else controller.enqueue(chunk);}}));
            let form: FormData;
            try { form=await new Response(stream,{headers:{'content-type':req.headers.get('content-type')!}}).formData(); }
            catch { throw new InboxError(count>MAX_MULTIPART_BYTES?'attachments_request_too_large':'bad_multipart',count>MAX_MULTIPART_BYTES?413:400); }
            const raw=form.get('reply'), partsFiles=form.getAll('attachments');
            if(typeof raw!=='string'||raw.length>32768||[...form.keys()].some(k=>!['reply','attachments'].includes(k)))throw new InboxError('bad_multipart',400);
            try { checkAttachmentCount(partsFiles.length);input=JSON.parse(raw); }
            catch { throw new InboxError('bad_attachment_manifest',400); }
            for(const f of partsFiles) {
              if(typeof f==='string')throw new InboxError('bad_attachment',400);
              files.push({name:f.name,bytes:new Uint8Array(await f.arrayBuffer())});
            }
          } else input=await req.json();
          const result = await core.actOnInbox(member.id,parts[3],input,files);
          await this.scheduleAlarm();
          return Response.json(result);
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      } catch (e) {
        return Response.json({ error: e instanceof InboxError ? e.message : "context_unavailable", ...(e instanceof InboxError && e.delivery ? {delivery:e.delivery,...(e.upstreamCode?{upstream_code:e.upstreamCode}:{})}:{}) }, { status: e instanceof InboxError ? e.status : 502 });
      }
    }
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
    const known =
      this.sql.exec("SELECT 1 FROM members WHERE token_hash = ? AND agent_bound = 1", hash).toArray().length > 0 ||
      this.sql.exec("SELECT 1 FROM pairing WHERE token_hash = ? AND expires_at > ?", hash, Date.now()).toArray().length > 0;
    if (!known) return new Response("unauthorized", { status: 401 });

    // 同一守护进程只保留最新连接
    for (const old of this.ctx.getWebSockets(hash)) old.close(4000, "replaced");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [hash]);
    pair[1].serializeAttachment({ tokenHash: hash } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string") return;
    const msg = parseDaemonMessage(raw);
    if (!msg) return;
    const att = ws.deserializeAttachment() as Attachment;
    if (msg.type === "hello") {
      ws.serializeAttachment({ ...att, hello: msg } satisfies Attachment);
      return;
    }
    const member = this.sql.exec<{ id: string }>("SELECT id FROM members WHERE token_hash = ?", att.tokenHash).toArray()[0];
    const spaceId = this.spaceId();
    if (!member || !spaceId) return;
    await this.core(spaceId).handleDaemonMessage(member.id, msg);
    await this.scheduleAlarm();
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "closed");
    } catch {
      /* 已关闭 */
    }
  }

  async alarm(): Promise<void> {
    const spaceId = this.spaceId();
    if (!spaceId) return;
    await this.core(spaceId).handleAlarm();
    await this.scheduleAlarm();
  }

  // ───── 内部 ─────

  private async scheduleAlarm() {
    const next = this.store().nextDeadline();
    if (next !== undefined) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAlarm();
  }

  private rememberSpace(spaceId: string) {
    this.sql.exec("INSERT OR IGNORE INTO meta (k, v) VALUES ('space_id', ?)", spaceId);
  }

  private spaceId(): string | undefined {
    return this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'space_id'").toArray()[0]?.v;
  }

  private core(spaceId: string): SpaceCore {
    const cfg = spaceConfig(this.env, spaceId);
    if (!cfg) throw new Error("unknown_space");
    this.feishu ??= new FeishuClient(cfg.credentials, cfg.space.chatId, this.env.FEISHU_BASE || undefined);
    return new SpaceCore({
      config: cfg.space,
      store: this.store(),
      feishu: this.feishu,
      daemons: this.hub(),
      now: () => Date.now(),
      log: { info: (event, meta) => console.log(JSON.stringify({ event, space: spaceId, ...meta })) },
    });
  }

  private hub(): DaemonHub {
    const socket = (memberId: string) => {
      const m = this.sql.exec<{ token_hash: string }>("SELECT token_hash FROM members WHERE id = ?", memberId).toArray()[0];
      if (!m) return undefined;
      return this.ctx.getWebSockets(m.token_hash).find((ws) => ws.readyState === WebSocket.OPEN);
    };
    const byHash = (hash: string) => this.ctx.getWebSockets(hash)[0];
    return {
      hello: (memberId) => {
        const ws = socket(memberId);
        if (ws) return (ws.deserializeAttachment() as Attachment).hello;
        // 绑定那一刻：成员刚写入，按 token 哈希找连接
        const m = this.sql.exec<{ token_hash: string }>("SELECT token_hash FROM members WHERE id = ?", memberId).toArray()[0];
        return m ? (byHash(m.token_hash)?.deserializeAttachment() as Attachment | undefined)?.hello : undefined;
      },
      isOnline: (memberId) => !!socket(memberId),
      send: (memberId, task: TaskMsg) => {
        const ws = socket(memberId);
        if (!ws) return false;
        try {
          ws.send(JSON.stringify(task));
          return true;
        } catch {
          return false;
        }
      },
      disconnect: (hash) => {
        const sockets=this.ctx.getWebSockets(hash);
        console.log(JSON.stringify({event:"daemon.revoked",connections:sockets.length}));
        for(const ws of sockets) {
          try {ws.close(4001,"binding revoked");}catch(e){console.log(JSON.stringify({event:"daemon.close_failed",error:String(e).slice(0,120)}));}
        }
      },
    };
  }

  private store(): SpaceStore {
    const sql = this.sql;
    const toMember = (r: Record<string, SqlStorageValue>): Member => ({
      id: String(r.id),
      openId: String(r.open_id),
      name: String(r.name),
      tokenHash: String(r.token_hash),
      agentBound: r.agent_bound === 1,
    });
    const toTask = (r: Record<string, SqlStorageValue>): Task => ({
      id: String(r.id),
      messageId: String(r.message_id),
      chatId: r.chat_id == null ? undefined : String(r.chat_id),
      threadId: r.thread_id == null ? undefined : String(r.thread_id),
      forwardedMessageId:r.forwarded_message_id==null?undefined:String(r.forwarded_message_id),
      approved:r.approved===1,
      approvalAudience:r.approval_audience==null?undefined:String(r.approval_audience),
      askerOpenId: String(r.asker_open_id),
      memberId: String(r.member_id),
      triage: r.triage === 1,
      mode: r.mode as Task["mode"],
      status: r.status as Task["status"],
      deadline: Number(r.deadline),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      reason: r.reason == null ? undefined : String(r.reason),
      notes: r.notes == null ? undefined : JSON.parse(String(r.notes)),
    });
    return {
      markEventSeen(id, now) {
        sql.exec("DELETE FROM seen_events WHERE at < ?", now - EVENT_TTL_MS);
        if (sql.exec("SELECT 1 FROM seen_events WHERE id = ?", id).toArray().length) return false;
        sql.exec("INSERT INTO seen_events (id, at) VALUES (?, ?)", id, now);
        return true;
      },
      getMemberByOpenId(openId) {
        const r = sql.exec("SELECT * FROM members WHERE open_id = ?", openId).toArray()[0];
        return r ? toMember(r) : undefined;
      },
      getMemberByTokenHash(hash) {
        const r = sql.exec("SELECT * FROM members WHERE token_hash = ? AND agent_bound = 1", hash).toArray()[0];
        return r ? toMember(r) : undefined;
      },
      upsertMember(m) {
        // 同一 token 或同一飞书身份重新绑定：以最新为准
        sql.exec("INSERT INTO members (id, open_id, name, token_hash,agent_bound) VALUES (?, ?, ?, ?,?) ON CONFLICT(open_id) DO UPDATE SET name=excluded.name,token_hash=excluded.token_hash,agent_bound=excluded.agent_bound", m.id, m.openId, m.name, m.tokenHash,m.agentBound?1:0);
        sql.exec("INSERT OR IGNORE INTO meta (k,v) VALUES ('members_initialized','1')");
      },
      membersInitialized() {
        return sql.exec("SELECT 1 FROM meta WHERE k='members_initialized'").toArray().length>0;
      },
      removeMember(openId,now) {
        sql.exec("DELETE FROM pairing WHERE token_hash IN (SELECT token_hash FROM members WHERE open_id=?)",openId);
        sql.exec("UPDATE tasks SET status='rejected',reason='member_removed',updated_at=? WHERE member_id=? AND status IN ('processing','pending','sending')",now,openId);
        sql.exec("DELETE FROM members WHERE open_id=?",openId);
      },
      putPairing(code, tokenHash, expiresAt) {
        sql.exec("DELETE FROM pairing WHERE expires_at < ?", Date.now());
        sql.exec("INSERT OR REPLACE INTO pairing (code, token_hash, expires_at) VALUES (?, ?, ?)", code, tokenHash, expiresAt);
      },
      takePairing(code, now) {
        const r = sql.exec<{ token_hash: string; expires_at: number }>("SELECT * FROM pairing WHERE code = ?", code).toArray()[0];
        sql.exec("DELETE FROM pairing WHERE code = ?", code);
        return r && r.expires_at > now ? r.token_hash : undefined;
      },
      insertTask(t) {
        sql.exec(
          "INSERT OR IGNORE INTO tasks (id, message_id, asker_open_id, member_id, mode, status, deadline, created_at, updated_at, reason, notes, triage, chat_id,thread_id,forwarded_message_id,approved,approval_audience) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          t.id, t.messageId, t.askerOpenId, t.memberId, t.mode, t.status, t.deadline, t.createdAt, t.updatedAt,
          t.reason ?? null, t.notes ? JSON.stringify(t.notes) : null, t.triage ? 1 : 0, t.chatId ?? null,t.threadId??null,t.forwardedMessageId??null,t.approved?1:0,t.approvalAudience??null,
        );
      },
      getTask(id) {
        const r = sql.exec("SELECT * FROM tasks WHERE id = ?", id).toArray()[0];
        return r ? toTask(r) : undefined;
      },
      taskForMessage(chatId,messageId) {
        const r=sql.exec("SELECT * FROM tasks WHERE (chat_id=? OR chat_id IS NULL) AND (message_id=? OR forwarded_message_id=?) ORDER BY created_at DESC,rowid DESC LIMIT 1",chatId,messageId,messageId).toArray()[0];
        return r?toTask(r):undefined;
      },
      updateTask(id, p) {
        sql.exec(
          "UPDATE tasks SET status = COALESCE(?, status), reason = COALESCE(?, reason), updated_at = COALESCE(?, updated_at), deadline = COALESCE(?, deadline), forwarded_message_id=COALESCE(?,forwarded_message_id),approved=COALESCE(?,approved) WHERE id = ?",
          p.status ?? null, p.reason ?? null, p.updatedAt ?? null, p.deadline ?? null,p.forwardedMessageId??null,p.approved===undefined?null:p.approved?1:0, id,
        );
      },
      pendingTasks(memberId) {
        return sql.exec("SELECT * FROM tasks WHERE member_id = ? AND status = 'pending' ORDER BY created_at", memberId).toArray().map(toTask);
      },
      dueTasks(now) {
        return sql.exec("SELECT * FROM tasks WHERE status IN ('processing', 'pending') AND deadline <= ?", now).toArray().map(toTask);
      },
      nextDeadline() {
        const r = sql.exec<{ d: number | null }>("SELECT MIN(deadline) AS d FROM tasks WHERE status IN ('processing', 'pending')").toArray()[0];
        return r?.d ?? undefined;
      },
    };
  }
}
