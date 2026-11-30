/**
 * 任务执行队列：同一守护进程一次只跑一个任务，其余按顺序等待。
 * 按服务器给的 deadline 计时（排队时间也算），截止前 LOCAL_MARGIN_MS 强制结束，保证本地先于服务器结束。
 */
import { LOCAL_MARGIN_MS, type DaemonToServer, type ErrorCode, type RepoRef, type TaskMsg } from "../../shared/protocol.ts";
import { parseTriage, type Tool } from "../../shared/messages.ts";

export class TaskError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

export interface ExecContext {
  spaceId: string;
  signal: AbortSignal; // 到点会 abort，执行器要结束子进程
}

export interface ExecResult {
  tool: Tool;
  model?: string;
  effort?: string;
  networked?: boolean;
  text: string;
  repo_ref: RepoRef;
}

export interface Executor {
  run(task: TaskMsg, ctx: ExecContext): Promise<ExecResult>;
}

type Respond = (m: DaemonToServer) => void;

interface Job {
  spaceId: string;
  task: TaskMsg;
  respond: Respond;
}

export class Runner {
  private queue: Job[] = [];
  private busy = false;
  private stopped = false;
  private activeAbort?: AbortController;
  private seen = new Set<string>();
  private executor: Executor;
  private now: () => number;
  private log: (s: string) => void;

  constructor(executor: Executor, opts: { now?: () => number; log?: (s: string) => void } = {}) {
    this.executor = executor;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  enqueue(spaceId: string, task: TaskMsg, respond: Respond): void {
    if (this.stopped) return;
    if (this.seen.has(task.task_id)) return;
    this.seen.add(task.task_id);
    respond({ type: "accepted", task_id: task.task_id });
    this.queue.push({ spaceId, task, respond });
    this.log(`收到任务 ${task.task_id}（${task.mode}，排队 ${this.queue.length - 1 + (this.busy ? 1 : 0)}）`);
    void this.pump();
  }

  /** 测试用：等队列跑完 */
  async idle(): Promise<void> {
    while (this.busy || this.queue.length) await new Promise((r) => setTimeout(r, 5));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.queue = [];
    this.activeAbort?.abort();
    await this.idle();
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      let job: Job | undefined;
      while ((job = this.queue.shift())) await this.runOne(job);
    } finally {
      this.busy = false;
    }
  }

  private async runOne({ spaceId, task, respond }: Job): Promise<void> {
    const budget = task.deadline - LOCAL_MARGIN_MS - this.now();
    if (budget <= 0) {
      this.log(`任务 ${task.task_id} 排队超过截止时间，不运行`);
      return respond({ type: "error", task_id: task.task_id, code: "expired" });
    }
    const ac = new AbortController();
    this.activeAbort = ac;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, budget);
    let execution: Promise<ExecResult> | undefined;
    try {
      execution = this.executor.run(task, { spaceId, signal: ac.signal });
      const r = await Promise.race([
        execution,
        new Promise<never>((_, rej) => ac.signal.addEventListener("abort", () => rej(new TaskError("expired")), { once: true })),
      ]);
      const triage = task.triage ? parseTriage(r.text) : undefined;
      if (task.triage && (!r.text.trim() || triage?.kind === "need_owner")) {
        respond({ type: "handoff", task_id: task.task_id, reason: triage?.kind === "need_owner" ? triage.reason : "分流未取得有效回答" });
        return;
      }
      respond({ type: "result", task_id: task.task_id, tool: r.tool, text: r.text, repo_ref: r.repo_ref,
        ...(r.networked!==undefined?{networked:r.networked}:{}),
        ...(r.model ? { model: r.model } : {}), ...(r.effort ? { effort: r.effort } : {}) });
      this.log(`任务 ${task.task_id} 完成`);
    } catch (e) {
      // 到点被结束时，执行器抛出什么都按超时算
      const code: ErrorCode = timedOut ? "expired" : e instanceof TaskError ? e.code : "tool_failed";
      const message = !timedOut && e instanceof TaskError && e.message !== e.code ? e.message.slice(0, 200) : undefined;
      respond({ type: "error", task_id: task.task_id, code, message });
      this.log(`任务 ${task.task_id} 失败：${code}`);
    } finally {
      clearTimeout(timer);
      ac.abort();
      // 执行器按契约响应 abort。等子进程退出、快照删除后再跑下一项，避免超时任务重叠。
      await execution?.catch(() => {});
      this.activeAbort = undefined;
    }
  }
}

/** M1：不调 Agent，只回“收到”，用来验证整条链路 */
export class EchoExecutor implements Executor {
  private tool: () => Tool;
  constructor(tool: () => Tool) {
    this.tool = tool;
  }
  async run(task: TaskMsg): Promise<ExecResult> {
    const ctx = task.thread.length ? `，帖子上下文 ${task.thread.length} 条` : "";
    return {
      tool: this.tool(),
      text: `收到（M1 链路测试，未调用 Agent${ctx}）。`,
      repo_ref: { branch: task.branch ?? "main", commit: "0000000" },
    };
  }
}
