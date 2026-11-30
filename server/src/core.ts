import { inboundImageExtension, inboundTypeSupported, type ResourceRef, type InboundBatch } from "../../shared/inbound.ts";
import { MAX_ATTACHMENT_BYTES, inspectAttachment, manifest, checkAttachmentCount, checkAttachmentSizes, AttachmentError, type AttachmentData, type AttachmentManifest } from "../../shared/attachments.ts";
/**
 * 空间业务逻辑：指令处理、任务状态机、去重、配对。
 * 不依赖 Cloudflare 接口；存储、飞书、守护进程连接都由外壳注入（见 do.ts）。
 * 约束（docs/02 第 4 节）：不存、不记录任何消息正文；只存绑定关系和任务元数据。
 */
import {
  parseCommand,
  helpReply,
  bindOkReply,
  bindInvalidReply,
  notBoundReply,
  bindNotMemberReply, memberAddedReply, memberRemovedReply, memberOnlyReply, alreadyMemberReply, noAgentReply,
  approveNotOwnerReply, noPendingReply, approveOfflineReply,
  offlineReply,
  forwardedReply, declinedReply, inboxExpiredReply, parseTriage,
  answerReply,
  revisedReply,
  timeoutReply,
  failedReply,
  dirtyWorktreeReply,
  noteIgnored,
  noteExternalGroup,
  noteReviseRedirected,
  processingText,
  PROCESSING_REACTION,
  type FeishuReply,
  type FeishuMention,
  type ThreadMessage,
} from "../../shared/messages.ts";
import {
  PAIRING_CODE_RE,
  PAIRING_TTL_MS,
  TASK_TIMEOUT_MS,
  type DaemonToServer,
  type HelloMsg,
  type Mode,
  type PairingRequest,
  type TaskMsg,
} from "../../shared/protocol.ts";

// ───── 依赖接口 ─────

export interface SpaceConfig {
  chatId: string; // 飞书群 ID
  repoUrl: string; // 例如 https://github.com/org/repo
  defaultBranch: string;
  botOpenId?: string; // 不填则由 FeishuApi.botOpenId() 获取
  threadLimit?: number; // 帖子上下文条数，默认 50
}

export interface Member {
  id: string; // = 飞书 open_id（P0 一人一个守护进程）
  openId: string;
  name: string;
  tokenHash: string;
  agentBound: boolean;
}

export type TaskStatus = "processing" | "done" | "failed" | "timeout" | "offline" | "rejected" | "pending" | "sending" | "declined" | "expired";

export interface Task {
  id: string; // 飞书事件 ID
  messageId: string;
  chatId?: string; // 旧任务为空时沿用原单群配置
  threadId?: string;
  forwardedMessageId?: string;
  approved?: boolean;
  approvalAudience?: string;
  askerOpenId: string;
  memberId: string;
  mode: Mode;
  status: TaskStatus;
  deadline: number;
  createdAt: number;
  updatedAt: number;
  reason?: string; // 失败原因代码
  triage?: boolean;
  notes?: string[]; // 回答前的提示（被忽略的人、修订改为只读）
}

export interface SpaceStore {
  /** 记录事件 ID；已存在返回 false（飞书重推） */
  markEventSeen(eventId: string, now: number): boolean;
  getMemberByOpenId(openId: string): Member | undefined;
  getMemberByTokenHash(hash: string): Member | undefined;
  upsertMember(m: Member): void;
  membersInitialized(): boolean;
  removeMember(openId: string, now: number): void;
  putPairing(code: string, tokenHash: string, expiresAt: number): void;
  /** 取出并删除配对码；不存在或过期返回 undefined */
  takePairing(code: string, now: number): string | undefined;
  insertTask(t: Task): void;
  getTask(id: string): Task | undefined;
  taskForMessage(chatId: string, messageId: string): Task | undefined;
  updateTask(id: string, patch: Partial<Pick<Task, "status" | "reason" | "updatedAt" | "deadline" | "forwardedMessageId" | "approved">>): void;
  pendingTasks(memberId: string): Task[];
  /** processing / pending 且截止时间 ≤ now */
  dueTasks(now: number): Task[];
  /** processing / pending 的最早截止时间 */
  nextDeadline(): number | undefined;
}

export interface FeishuApi {
  resourceRefs?(msg: IncomingFeishuMessage): Promise<ResourceRef[]>;
  downloadResource?(ref: ResourceRef, maxBytes: number): Promise<Uint8Array<ArrayBuffer>>;
  audience(chatId:string):Promise<{name:string;memberIds:string[];external:boolean}>;
  sendText?(chatId:string,text:string):Promise<void>;
  botOpenId(): Promise<string>;
  message(messageId: string): Promise<IncomingFeishuMessage>;
  reply(messageId: string, r: FeishuReply): Promise<string | void>;
  upload(a: AttachmentData): Promise<string>;
  replyFile(messageId: string, fileKey: string): Promise<string | void>;
  addReaction(messageId: string, emojiType: string): Promise<void>;
  /** 群成员显示名；取不到返回 undefined */
  userName(openId: string, chatId?:string): Promise<string | undefined>;
  /** 帖子上下文（只在内存里使用） */
  thread(msg: IncomingFeishuMessage, limit: number): Promise<ThreadMessage[]>;
  threadUrl(msg: IncomingFeishuMessage): string | undefined | Promise<string | undefined>;
}

export interface DaemonHub {
  /** 在线时返回最近一次 hello；离线返回 undefined */
  hello(memberId: string): HelloMsg | undefined;
  isOnline(memberId: string): boolean;
  send(memberId: string, task: TaskMsg): boolean;
  disconnect(tokenHash: string): void;
}

export interface Logger {
  /** 只能记录元数据（ID、状态、原因代码），不能记录正文 */
  info(event: string, meta?: Record<string, string | number | boolean | undefined>): void;
}

export interface Deps {
  config: SpaceConfig;
  store: SpaceStore;
  feishu: FeishuApi;
  daemons: DaemonHub;
  now: () => number;
  log: Logger;
}

// ───── 飞书事件（im.message.receive_v1，只取用到的字段） ─────

export interface IncomingFeishuMessage {
  eventId: string;
  messageId: string;
  chatId: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  messageType: string;
  text: string; // 文本消息的 content.text；非文本为空串
  mentions: FeishuMention[];
  senderOpenId: string;
  senderIsBot: boolean;
}

/** 把飞书事件 JSON（已解密）转成 IncomingFeishuMessage；不是接收消息事件返回 null */
export function toIncoming(evt: unknown): IncomingFeishuMessage | null {
  const e = evt as {
    header?: { event_id?: string; event_type?: string };
    event?: {
      sender?: { sender_id?: { open_id?: string }; sender_type?: string };
      message?: {
        message_id?: string;
        chat_id?: string;
        root_id?: string;
        parent_id?: string;
        thread_id?: string;
        message_type?: string;
        content?: string;
        mentions?: { key?: string; id?: { open_id?: string }; name?: string }[];
      };
    };
  };
  if (e?.header?.event_type !== "im.message.receive_v1") return null;
  const m = e.event?.message;
  const eventId = e.header.event_id;
  if (!eventId || !m?.message_id || !m.chat_id) return null;
  let text = "";
  if ((m.message_type === "text" || m.message_type === "post") && m.content) {
    try {
      const content = JSON.parse(m.content);
      if (m.message_type === "text") text = String(content.text ?? "");
      else {
        const post = content.zh_cn ?? content.en_us ?? content;
        const lines = (post.content ?? []) as { tag: string; text?: string; user_id?: string }[][];
        text = [post.title ?? "", ...lines.map((line) => line.map((node) => {
          if (node.tag === "at") {
            const mention = m.mentions?.find((x) => x.key === node.user_id || x.id?.open_id === node.user_id);
            return mention?.key ?? "";
          }
          return node.text ?? "";
        }).join(""))].join("\n");
      }
    } catch {
      text = "";
    }
  }
  return {
    eventId,
    messageId: m.message_id,
    chatId: m.chat_id,
    rootId: m.root_id || undefined,
    parentId: m.parent_id || undefined,
    threadId: m.thread_id || undefined,
    messageType: m.message_type ?? "",
    text,
    mentions: (m.mentions ?? [])
      .filter((x) => x.key && x.id?.open_id)
      .map((x) => ({ key: x.key!, openId: x.id!.open_id!, name: x.name ?? "" })),
    senderOpenId: e.event?.sender?.sender_id?.open_id ?? "",
    senderIsBot: e.event?.sender?.sender_type !== "user",
  };
}

// ───── 业务 ─────

export class SpaceCore {
  private d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** 处理一条群消息事件。外壳已完成验签与解密。 */
  async handleMessage(msg: IncomingFeishuMessage): Promise<void> {
    const { store, config, feishu, log } = this.d;
    const now = this.d.now();

    if (!store.markEventSeen(msg.eventId, now)) return log.info("ignore.duplicate", { event: msg.eventId });

    const botOpenId = config.botOpenId ?? (await feishu.botOpenId());
    const cmd = parseCommand({
      text: msg.text,
      mentions: msg.mentions,
      senderOpenId: msg.senderOpenId,
      senderIsBot: msg.senderIsBot,
      botOpenId,
    });
    log.info("command", { event: msg.eventId, kind: cmd.kind });

    switch (cmd.kind) {
      case "ignore":
        return;
      case "help":
        return this.reply(msg.messageId, helpReply());
      case "bind":
        return this.bind(msg, cmd.code);
      case "approve":
      case "decline": {
        try {await this.handleApproval(msg,cmd);}
        catch(e){log.info('approval.failed',{task:msg.eventId,error:errorCode(e)});await this.reply(msg.messageId,failedReply(store.getMemberByOpenId(msg.senderOpenId)?.name??'成员','暂时无法读取待办或核对群信息，请稍后重试，或在本地会话处理。'));}
        return;
      }
      case "add_member":
      case "remove_member": {
        if (!store.getMemberByOpenId(msg.senderOpenId)) return this.reply(msg.messageId, memberOnlyReply());
        const changed: string[] = [], existing: string[] = [];
        for (const target of new Map(cmd.targets.map(t => [t.openId, t])).values()) {
          const member = store.getMemberByOpenId(target.openId);
          if (cmd.kind === "add_member") {
            if (member) { existing.push(target.name); continue; }
            store.upsertMember({id:target.openId,openId:target.openId,name:target.name,tokenHash:`unbound:${crypto.randomUUID()}`,agentBound:false});
            changed.push(target.name);
          } else if (member) {
            store.removeMember(target.openId, now);
            this.d.daemons.disconnect(member.tokenHash);
            changed.push(target.name);
          }
        }
        if (cmd.kind === "remove_member") return this.reply(msg.messageId, memberRemovedReply(changed));
        if (changed.length) {
          await this.reply(msg.messageId, memberAddedReply(changed));
          await this.notifyNewMembers(changed.join("、"));
        }
        if (existing.length) await this.reply(msg.messageId, alreadyMemberReply(existing));
        return;
      }
      case "ask":
      case "revise": {
        const self = cmd.kind === "revise" || cmd.targetOpenId === msg.senderOpenId;
        const targetOpenId = cmd.kind === "revise" ? msg.senderOpenId : cmd.targetOpenId;
        const member = store.getMemberByOpenId(targetOpenId);
        if (!member) {
          const name = self ? undefined : cmd.kind === "ask" ? cmd.targetName : undefined;
          return this.reply(msg.messageId, notBoundReply(name));
        }
        if (!member.agentBound) return this.reply(msg.messageId, noAgentReply(member.name));
        const notes: string[] = [];
        if (cmd.kind === "ask") {
          if (cmd.ignoredNames.length) notes.push(noteIgnored(cmd.ignoredNames));
          if (cmd.reviseRedirected) notes.push(noteReviseRedirected(member.name));
        }
        const task: Task = {
          id: msg.eventId,
          messageId: msg.messageId,
          chatId: msg.chatId,
          threadId: msg.threadId,
          askerOpenId: msg.senderOpenId,
          memberId: member.id,
          mode: cmd.kind === "revise" ? "revise" : "read",
          status: "processing",
          deadline: now + TASK_TIMEOUT_MS,
          createdAt: now,
          updatedAt: now,
          triage: !self,
          notes: notes.length ? notes : undefined,
        };
        try {
          const audience=await this.audience(msg.chatId);
          if(audience.external){
            if(!self){store.insertTask(task);return this.handoff(task,"external");}
            task.notes=[...notes,noteExternalGroup()];
          }
        }catch{if(!self){store.insertTask(task);return this.handoff(task,"need_owner");}}
        const hello = this.d.daemons.hello(member.id);
        if (!hello || !this.d.daemons.isOnline(member.id)) {
          store.insertTask(task);
          if (!self) return this.handoff(task, "offline");
          this.finish(task.id, "offline");
          return this.reply(msg.messageId, offlineReply(member.name));
        }
        if (!self && (!hello.auto_answer || !hello.triage)) {
          store.insertTask(task);
          return this.handoff(task, "no_triage");
        }
        store.insertTask(task);

        const limit = config.threadLimit ?? 50;
        const [thread, askerName, threadUrl] = await Promise.all([
          feishu.thread(msg, limit).catch((e: unknown) => {
            // 取不到上下文仍继续回答，但必须留下错误码（常见原因：读群消息权限未开通）
            log.info("feishu.thread_failed", { task: task.id, error: errorCode(e) });
            return [] as ThreadMessage[];
          }),
          self ? Promise.resolve(member.name) : feishu.userName(msg.senderOpenId,msg.chatId).catch(() => undefined),
          task.mode === "revise" ? Promise.resolve(feishu.threadUrl(msg)).catch((e: unknown) => {
            log.info("feishu.thread_url_failed", { task: task.id, error: errorCode(e) });
            return undefined;
          }) : Promise.resolve(undefined),
        ]);
        if (store.getMemberByOpenId(member.openId)?.tokenHash !== member.tokenHash || store.getTask(task.id)?.status !== "processing") return;
        const question = cmd.kind === "revise" ? cmd.request : cmd.question;
        const sent = this.d.daemons.send(member.id, {
          type: "task",
          ...(hello.inbound ? { inbound: true } : {}),
          task_id: task.id,
          mode: task.mode,
          question,
          triage: task.triage,
          branch: cmd.branch ?? config.defaultBranch,
          thread,
          thread_url: threadUrl,
          asker_name: askerName ?? "同事",
          member_name: member.name,
          deadline: task.deadline,
        });
        if (!sent) {
          if (!self) return this.handoff(task, "offline");
          this.finish(task.id, "offline");
          return this.reply(msg.messageId, offlineReply(member.name));
        }
        log.info("task.sent", { task: task.id, mode: task.mode });
        try {
          await feishu.addReaction(msg.messageId, PROCESSING_REACTION);
        } catch {
          await this.reply(msg.messageId, processingText(member.name));
        }
        return;
      }
    }
  }

  private async handleApproval(msg:IncomingFeishuMessage, command:{kind:'approve'}|{kind:'decline';reason:string}):Promise<void> {
    const {store,feishu,daemons}=this.d;
    const member=store.getMemberByOpenId(msg.senderOpenId);
    if(!member?.agentBound)return void await this.reply(msg.messageId,approveNotOwnerReply());
    const parent=msg.parentId??msg.rootId;
    let task=parent?store.taskForMessage(msg.chatId,parent):undefined;
    if(task && task.memberId!==member.id)return void await this.reply(msg.messageId,approveNotOwnerReply());
    if(!task) {
      const candidates:Task[]=[];
      for(const t of store.pendingTasks(member.id)) {
        if(t.deadline<=this.d.now() || (t.chatId??this.d.config.chatId)!==msg.chatId)continue;
        const source=t.threadId?undefined:await feishu.message(t.messageId);
        if((t.threadId??source?.threadId)!==msg.threadId)continue;
        candidates.push(t);
      }
      candidates.sort((a,b)=>b.createdAt-a.createdAt);
      if(!msg.threadId && candidates.length>1)return void await this.reply(msg.messageId,noPendingReply(true));
      task=candidates[0];
    }
    if(!task || task.status!=='pending' || task.deadline<=this.d.now())return void await this.reply(msg.messageId,noPendingReply());
    const source=await feishu.message(task.messageId);
    if(source.chatId!==msg.chatId || (msg.threadId && source.threadId!==msg.threadId))return void await this.reply(msg.messageId,noPendingReply());
    if(command.kind==='decline') {
      if(store.getTask(task.id)?.status!=='pending' || store.getMemberByOpenId(member.id)?.tokenHash!==member.tokenHash)return;
      this.finish(task.id,'sending');
      try {await feishu.reply(task.messageId,declinedReply(member.name,command.reason));if(store.getTask(task.id)?.status==='sending')this.finish(task.id,'declined');}
      catch {if(store.getTask(task.id)?.status==='sending')this.finish(task.id,'failed','reply_delivery_unknown');}
      return;
    }
    const hello=daemons.hello(member.id);
    if(!hello || !daemons.isOnline(member.id))return void await this.reply(msg.messageId,approveOfflineReply(member.name));
    if(!hello.approval)return void await this.reply(msg.messageId,approveOfflineReply(member.name,true));
    // 放行的是此刻这个群的这条问题；发送前复核同一受众。
    const audience=await this.audience(source.chatId);
    const [thread,askerName]=await Promise.all([feishu.thread(source,this.d.config.threadLimit??50),feishu.userName(task.askerOpenId,source.chatId).catch(()=>undefined)]);
    if(store.getTask(task.id)?.status!=='pending' || task.deadline<=this.d.now() || store.getMemberByOpenId(member.id)?.tokenHash!==member.tokenHash)return;
    const child:Task={...task,id:msg.eventId,threadId:source.threadId,approved:true,approvalAudience:JSON.stringify(audience),mode:'read',triage:false,
      status:'processing',createdAt:this.d.now(),updatedAt:this.d.now(),deadline:this.d.now()+TASK_TIMEOUT_MS,forwardedMessageId:undefined,reason:undefined};
    store.insertTask(child);
    this.finish(task.id,'done','approved');
    const parsed=parseCommand({...source,botOpenId:this.d.config.botOpenId??await feishu.botOpenId()});
    if(store.getTask(child.id)?.status!=='processing' || store.getMemberByOpenId(member.id)?.tokenHash!==member.tokenHash)return;
    const sent=daemons.send(member.id,{type:'task',task_id:child.id,mode:'read',approved:true,triage:false,inbound:hello.inbound,
      question:parsed.kind==='ask'?parsed.question:parsed.kind==='revise'?parsed.request:source.text,
      branch:(parsed.kind==='ask'||parsed.kind==='revise'?parsed.branch:undefined)??this.d.config.defaultBranch,
      thread,asker_name:askerName??'同事',member_name:member.name,deadline:child.deadline});
    if(!sent) {
      this.finish(child.id,'offline');this.finish(task.id,'pending','offline');
      await this.reply(msg.messageId,approveOfflineReply(member.name));
    }else{try{await feishu.addReaction(msg.messageId,PROCESSING_REACTION);}catch{/* 回答仍回原问题 */}}
  }

  private async bind(msg: IncomingFeishuMessage, code: string): Promise<void> {
    const { store, feishu } = this.d;
    const previous = store.getMemberByOpenId(msg.senderOpenId);
    if (!previous && store.membersInitialized()) return this.reply(msg.messageId, bindNotMemberReply());
    const hash = store.takePairing(code, this.d.now());
    if (!hash) return this.reply(msg.messageId, bindInvalidReply());
    const occupied = store.getMemberByTokenHash(hash);
    if (occupied && occupied.openId !== msg.senderOpenId) return this.reply(msg.messageId, bindInvalidReply());
    const name = (await feishu.userName(msg.senderOpenId,msg.chatId).catch(() => undefined)) ?? "成员";
    // 查询飞书时成员可能被移除，不能借进行中的绑定重新加入。
    if ((previous && store.getMemberByOpenId(msg.senderOpenId)?.tokenHash !== previous.tokenHash) ||
        (!previous && store.membersInitialized())) return this.reply(msg.messageId, bindNotMemberReply());
    const isNew=!store.getMemberByOpenId(msg.senderOpenId);
    store.upsertMember({ id: msg.senderOpenId, openId: msg.senderOpenId, name, tokenHash: hash, agentBound:true });
    if(previous?.agentBound && previous.tokenHash!==hash)this.d.daemons.disconnect(previous.tokenHash);
    this.d.log.info("member.bound", { member: msg.senderOpenId });
    const tool = this.d.daemons.hello(msg.senderOpenId)?.tool;
    await this.reply(msg.messageId, bindOkReply(name, tool));
    if(isNew) await this.notifyNewMembers(name);
  }

  private async notifyNewMembers(name:string) {
      const notice=`新成员${name}已加入 Quorum 空间。请现有成员检查授权目录：只放愿意给公司内同事看的资料。`;
      try {if(this.d.feishu.sendText)await this.d.feishu.sendText(this.d.config.chatId,notice);}
      catch{this.d.log.info("member.notice_failed",{});}
  }

  /** 守护进程发来的消息。hello 由外壳保存，这里只处理任务相关的。 */
  async handleDaemonMessage(memberId: string, m: DaemonToServer): Promise<void> {
    if (m.type === "hello" || m.type === "accepted") return;
    const task = this.d.store.getTask(m.task_id);
    if (!task || task.memberId !== memberId || task.status !== "processing") {
      // 迟到的结果（已超时 / 已完成）一律丢弃
      return this.d.log.info("result.dropped", { task: m.task_id, status: task?.status });
    }
    const member = this.d.store.getMemberByOpenId(memberId);
    if (!member?.agentBound) return;
    const name = member?.name ?? "成员";

    if (task.triage) {
      if (m.type === "handoff" || m.type === "error") return this.handoff(task, "need_owner");
      const triage = parseTriage(m.text);
      if (!m.text.trim() || triage.kind === "need_owner") return this.handoff(task, "need_owner");
    }
    if (m.type === "handoff") return;
    if (m.type === "result") {
      const self=task.askerOpenId===member.openId;
      try {
        const audience=await this.audience(task.chatId??this.d.config.chatId);
        if(self){if(audience.external)task.notes=[...new Set([...(task.notes??[]),noteExternalGroup()])];}
        else if(task.approved ? JSON.stringify(audience)!==task.approvalAudience : audience.external)return this.handoff(task,audience.external?'external':'need_owner');
      }
      catch{if(!self)return this.handoff(task,"need_owner");}
      if(this.d.store.getMemberByOpenId(memberId)?.tokenHash!==member.tokenHash || this.d.store.getTask(task.id)?.status!=="processing")return;
      this.finish(task.id, "done");
      if (task.mode === "revise") {
        return this.reply(
          task.messageId,
          revisedReply({
            memberName: name,
            tool: m.tool,
            model: m.model,
            effort: m.effort,
            summary: m.text,
            notes: task.notes,
            branch: m.repo_ref.branch,
            commit: m.repo_ref.commit,
            commitUrl: commitUrl(this.d.config.repoUrl, m.repo_ref.commit),
            defaultBranch: this.d.config.defaultBranch,
          }),
        );
      }
      return this.reply(
        task.messageId,
        answerReply({
          memberName: name,
          askerOpenId: task.askerOpenId,
          tool: m.tool,
          model: m.model,
          effort: m.effort,
          text: m.text,
          repoRef: m.repo_ref,
          notes: task.notes,
          approved: task.approved,
          networked:m.networked,
        }),
      );
    }

    // error
    if (m.code === "expired") {
      this.finish(task.id, "timeout", m.code);
      return this.reply(task.messageId, timeoutReply(name));
    }
    this.finish(task.id, "failed", m.code);
    if (m.code === "dirty_worktree") return this.reply(task.messageId, dirtyWorktreeReply());
    return this.reply(task.messageId, failedReply(name, m.message || DEFAULT_REASON[m.code] || m.code));
  }

  /** 定时检查超时任务；返回下一次需要检查的时间 */
  async handleAlarm(): Promise<number | undefined> {
    const now = this.d.now();
    for (const t of this.d.store.dueTasks(now)) {
      if (t.status === "pending") {
        this.finish(t.id, "expired");
        await this.reply(t.messageId, inboxExpiredReply(this.d.store.getMemberByOpenId(t.memberId)?.name ?? "成员"));
        continue;
      }
      if (t.triage) { await this.handoff(t, "need_owner"); continue; }
      this.finish(t.id, "timeout", "server_timeout");
      const name = this.d.store.getMemberByOpenId(t.memberId)?.name ?? "成员";
      await this.reply(t.messageId, timeoutReply(name));
    }
    return this.d.store.nextDeadline();
  }

  private async handoff(task: Task, why: "need_owner" | "no_triage" | "offline" | "external") {
    if(!this.d.store.getMemberByOpenId(task.memberId)?.agentBound || this.d.store.getTask(task.id)?.status!=="processing")return;
    this.d.store.updateTask(task.id, { status: "pending", reason: why, approved:false,
      deadline: task.createdAt + 3 * 24 * 3600_000, updatedAt: this.d.now() });
    const name = this.d.store.getMemberByOpenId(task.memberId)?.name ?? "成员";
    // 分流原因来自模型，不持久化，也不把异常详情或任意模型输出发给群成员。
    const id=await this.replyId(task.messageId, forwardedReply(name, why));
    if(typeof id==='string' && this.d.store.getTask(task.id)?.status==='pending')this.d.store.updateTask(task.id,{forwardedMessageId:id});
  }

  private async audience(chatId:string) {
    const raw=await this.d.feishu.audience(chatId);
    if(typeof raw.external!=='boolean')throw new Error('chat_boundary_unknown');
    const memberIds=[...new Set(raw.memberIds)].sort();
    return {chatId,name:raw.name,memberIds,external:raw.external};
  }

  /** 所有 HTTP 待办操作必须先由外壳用 token 解析本人身份。正文只在此请求的内存中。 */
  async inbox(memberId: string, id?: string) {
    if (!id) return this.d.store.pendingTasks(memberId).filter(t => t.deadline > this.d.now())
      .map(t => ({ id: t.id, createdAt: t.createdAt, deadline: t.deadline, reason: t.reason }));
    const task = this.pending(memberId, id);
    const context = await this.context(task);
    this.pending(memberId, id);
    return context;
  }

  private async context(task: Task) {
    const { id } = task;
    const message = await this.d.feishu.message(task.messageId);
    if (message.chatId !== (task.chatId??this.d.config.chatId)) throw new InboxError("wrong_chat", 403);
    // 上下文不吞错误；提问者姓名取不到时仍有可核对的 open_id。
    const [thread, askerName] = await Promise.all([
      this.d.feishu.thread(message, 50), this.d.feishu.userName(task.askerOpenId,message.chatId).catch(() => undefined),
    ]);
    const audience = await this.audience(message.chatId);
    const question = message.text;
    const resources = await this.d.feishu.resourceRefs?.(message);
    const bytes = new TextEncoder().encode(JSON.stringify({ question, thread, audience, ...(resources ? { resources } : {}) }));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const version = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
    return { id, audience: {chatId:audience.chatId,name:audience.name,external:audience.external,memberCount:audience.memberIds.length}, asker: { openId: task.askerOpenId, name: askerName }, question, thread, version, deadline: task.deadline };
  }

  /** 只允许读取本人仍在处理/等待的任务；资源位置一律从飞书原消息重取，不接受客户端 key。 */
  async inbound(memberId: string, id: string): Promise<InboundBatch> {
    const tokenHash=this.d.store.getMemberByOpenId(memberId)?.tokenHash;
    const check = () => {
      const member=this.d.store.getMemberByOpenId(memberId);
      if(!member?.agentBound || member.tokenHash!==tokenHash)throw new InboxError("unauthorized",401);
      const t = this.d.store.getTask(id);
      if (!t || t.memberId !== memberId) throw new InboxError("not_found",404);
      if (!["pending","processing"].includes(t.status) || t.deadline <= this.d.now()) throw new InboxError("not_pending",409);
      return t;
    };
    const t=check(), message=await this.d.feishu.message(t.messageId);
    if(message.chatId!==(t.chatId??this.d.config.chatId))throw new InboxError("wrong_chat",403);
    const refs=await this.d.feishu.resourceRefs?.(message)??[];
    const out:InboundBatch={items:[],files:[]};let total=0;
    for(const [i,ref] of refs.entries()) {
      const item:InboundBatch['items'][number]={messageId:ref.messageId,name:ref.name,status:'limit'};
      out.items.push(item);
      if(i>=5)continue;
      if(!inboundTypeSupported(ref.name,ref.type)){item.status='unsupported';continue;}
      try {
        check();
        const bytes=await this.d.feishu.downloadResource!(ref,MAX_ATTACHMENT_BYTES-total);
        if(bytes.length===0 || bytes.length>MAX_ATTACHMENT_BYTES-total){item.status='limit';continue;}
        if(ref.type==='image') {
          const ext=inboundImageExtension(bytes);
          if(!ext){item.status='unsupported';continue;}
          item.name=ref.name.replace(/\.[^.]*$/,'')+'.'+ext;
        }
        item.status='attached';item.index=out.files.length;total+=bytes.length;
        out.files.push({name:item.name,bytes});
      }catch(e){this.d.log.info('feishu.resource_failed',{task:id,error:errorCode(e)});item.status=(e as Error).message==='resource_size_limit'?'limit':'download_failed';}
    }
    check();return out;
  }

  private pending(memberId: string, id: string): Task {
    if(!this.d.store.getMemberByOpenId(memberId)?.agentBound)throw new InboxError("unauthorized",401);
    const task = this.d.store.getTask(id);
    if (!task || task.memberId !== memberId) throw new InboxError("not_found", 404);
    if (task.status !== "pending" || task.deadline <= this.d.now()) throw new InboxError("not_pending", 409);
    return task;
  }

  async actOnInbox(memberId: string, id: string, input: unknown, files: {name: string; bytes: Uint8Array<ArrayBuffer>}[] = []) {
    const tokenHash=this.d.store.getMemberByOpenId(memberId)?.tokenHash;
    const checkMember=()=>{
      const member=this.d.store.getMemberByOpenId(memberId);
      if(!member?.agentBound || member.tokenHash!==tokenHash)throw new InboxError("unauthorized",401);
    };
    checkMember();
    const body = input as { action?: string; text?: string; version?: string; confirmed?: boolean; tool?: "codex" | "claude"; attachments?: AttachmentManifest[]; imageKeys?: unknown; fileKeys?: unknown };
    if (!body || !["reply", "decline"].includes(body.action ?? "") || typeof body.text !== "string" ||
        !body.text.trim() || body.text.length > 8000 || body.confirmed !== true ||
        (body.tool !== "codex" && body.tool !== "claude") || body.imageKeys !== undefined || body.fileKeys !== undefined)
      throw new InboxError("bad_request", 400);
    this.pending(memberId, id); // 在扫描或上传任何内容前核对归属。
    let attachments: AttachmentData[] = [];
    try {
      checkAttachmentCount(files.length);
      checkAttachmentSizes(files.map(f=>({size:f.bytes.length,kind:/\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name)?"image":"file"})));
      for (const file of files) attachments.push(await inspectAttachment(file.name,file.bytes));
    } catch(e) { if(e instanceof AttachmentError) throw new InboxError(e.message,400); throw e; }
    if ((files.length && body.action !== "reply") ||
        JSON.stringify(body.attachments ?? []) !== JSON.stringify(attachments.map(manifest)))
      throw new InboxError("attachment_confirmation_mismatch",400);
    const fresh = await this.inbox(memberId, id);
    checkMember();
    if (Array.isArray(fresh) || !body.version || fresh.version !== body.version) throw new InboxError("context_changed", 409);
    const task = this.pending(memberId, id);
    // 先认领再上传：并发窗口只能有一个开始产生外部副作用。
    this.finish(id, "sending");
    const name = this.d.store.getMemberByOpenId(memberId)?.name ?? "成员";
    const delivery: DeliveryReport = {card:"not_sent", files:attachments.filter(a=>a.kind==='file').map(a=>({name:a.name,status:"not_sent"})), uploads:attachments.map(a=>({name:a.name,status:"not_sent"}))};
    let phase: "upload" | "context" | "send" = "upload";
    try {
      const imageKeys: string[] = [], fileKeys: string[] = [];
      for (const [i,a] of attachments.entries()) {
        checkMember();
        delivery.uploads[i].status = "unknown";
        const key = await this.d.feishu.upload(a);
        delivery.uploads[i].status = "sent";
        (a.kind==='image'?imageKeys:fileKeys).push(key);
      }
      // 上传可能耗时。所有上传完成后、首条可见消息之前再检查一次话题。
      {
        phase = "context";
        const current = await this.context(task);
        checkMember();
        if(current.version !== body.version) throw new InboxError("context_changed",409);
        if(task.deadline<=this.d.now()) throw new InboxError("not_pending",409);
      }
      phase = "send";
      delivery.card = "unknown";
      await this.d.feishu.reply(task.messageId, body.action === "decline" ? declinedReply(name,body.text)
        : answerReply({memberName:name,askerOpenId:task.askerOpenId,tool:body.tool,text:body.text,confirmed:true,imageKeys,fileNames:delivery.files.map(f=>f.name)}));
      delivery.card = "sent";
      for(const [i,key] of fileKeys.entries()) {
        checkMember();
        delivery.files[i].status = "unknown";
        await this.d.feishu.replyFile(task.messageId,key);
        delivery.files[i].status = "sent";
      }
      this.finish(id, body.action === "decline" ? "declined" : "done");
      return {ok:true,delivery};
    } catch(e) {
      // 发帖前失败仍可由本人手动重试；发帖开始后不自动恢复，避免重复可见消息。
      if(this.d.store.getTask(id)?.status==='sending')this.finish(id,phase==='send'?"failed":"pending",phase==='send'?"reply_delivery_unknown":"attachment_not_posted");
      const error = e instanceof InboxError ? e : new InboxError(phase==='send'?"delivery_unknown_check_thread_do_not_retry":"attachment_upload_failed_no_messages_sent",502);
      error.delivery=delivery;
      if(e instanceof Error && /^feishu_[a-z0-9_]+_-?\d+$/.test(e.message)) error.upstreamCode=e.message;
      throw error;
    }
  }

  /** POST /spaces/<id>/pairing */
  handlePairing(req: unknown): { ok: true } | { ok: false; error: string } {
    const r = req as Partial<PairingRequest>;
    if (typeof r?.code !== "string" || !PAIRING_CODE_RE.test(r.code)) return { ok: false, error: "bad_code" };
    if (typeof r.token_hash !== "string" || !/^[0-9a-f]{64}$/.test(r.token_hash)) return { ok: false, error: "bad_hash" };
    this.d.store.putPairing(r.code, r.token_hash, this.d.now() + PAIRING_TTL_MS);
    return { ok: true };
  }

  private finish(id: string, status: TaskStatus, reason?: string) {
    this.d.store.updateTask(id, { status, reason, updatedAt: this.d.now() });
    this.d.log.info("task.finish", { task: id, status, reason });
  }

  private async reply(messageId: string, r: FeishuReply): Promise<void> {
    await this.replyId(messageId,r);
  }

  private async replyId(messageId: string, r: FeishuReply): Promise<string | void> {
    try {
      return await this.d.feishu.reply(messageId, r);
    } catch (e) {
      this.d.log.info("feishu.reply_failed", { message: messageId, error: errorCode(e) });
    }
  }
}

const DEFAULT_REASON: Partial<Record<string, string>> = {
  tool_failed: "本地工具运行出错",
  push_failed: "已提交但推送失败",
  repo_failed: "拉取或检出仓库失败",
  bad_config: "守护进程没有为这个空间配置好",
};

/** GitHub / Gitee 的提交链接；认不出的仓库地址返回 undefined */
export function commitUrl(repoUrl: string, sha: string): string | undefined {
  const m = repoUrl.trim().match(/^(?:https:\/\/|git@)(github\.com|gitee\.com)[/:]([^/]+)\/(.+?)(?:\.git)?\/?$/);
  return m ? `https://${m[1]}/${m[2]}/${m[3]}/commit/${sha}` : undefined;
}

function errorCode(e: unknown): string {
  return e instanceof Error ? e.message.slice(0, 120) : "unknown";
}

export interface DeliveryReport {
  card: "not_sent" | "sent" | "unknown";
  files: {name:string;status:"not_sent"|"sent"|"unknown"}[];
  uploads: {name:string;status:"not_sent"|"sent"|"unknown"}[];
}
export class InboxError extends Error {
  delivery?: DeliveryReport;
  upstreamCode?: string;
  status: number;
  constructor(code: string, status: number) { super(code); this.status = status; }
}
