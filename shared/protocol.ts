/**
 * 守护进程 ↔ 路由服务的 WebSocket 协议（JSON）。两端共用。
 * 依据：docs/02-后端交接.md 第 8 节。纯类型 + 少量校验，无 I/O。
 */
import type { Tool, ThreadMessage } from "./messages.ts";

export type Mode = "read" | "revise";

export interface RepoRef {
  branch: string;
  commit: string;
}

// ───── 守护进程 → 服务器 ─────

/** 连上后第一条；配置变更后重发 */
export interface HelloMsg {
  type: "hello";
  tool: Tool;
  auto_answer: boolean;
  daemon_version: string;
  inbound?: boolean; // 支持按任务鉴权下载附件
  triage?: boolean; // 明确支持分流；旧守护进程不能替本人直接回答
  approval?: boolean; // 支持本人同意后的只读回答提示词
}

export interface AcceptedMsg {
  type: "accepted";
  task_id: string;
}

export interface ResultMsg {
  type: "result";
  task_id: string;
  tool: Tool;
  model?: string; // 拥有者为该次调用配置的模型，不是模型自述
  effort?: string;
  networked?: boolean; // 本次调用允许联网，并非逐次联网审计
  text: string; // 只读为回答，修订为改动摘要
  repo_ref: RepoRef; // 只读为所读版本，修订为新提交
}

export const ERROR_CODES = [
  "dirty_worktree",
  "expired",
  "tool_failed",
  "push_failed",
  "repo_failed",
  "bad_config",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorMsg {
  type: "error";
  task_id: string;
  code: ErrorCode;
  message?: string; // 可展示的简短说明
}

export type DaemonToServer = HelloMsg | AcceptedMsg | ResultMsg | ErrorMsg | { type: "handoff"; task_id: string; reason: string };

// ───── 服务器 → 守护进程 ─────

export interface TaskMsg {
  type: "task";
  task_id: string;
  mode: Mode;
  question: string;
  triage?: boolean;
  approved?: boolean;
  inbound?: boolean; // 附件按 HTTP 取，不塞进 WebSocket
  branch?: string; // 只读时为空 = 空间默认分支
  thread: ThreadMessage[];
  thread_url?: string;
  asker_name: string;
  member_name: string;
  deadline: number; // 毫秒时间戳
}

export type ServerToDaemon = TaskMsg;

// ───── 配对（HTTP） ─────

/** POST /spaces/<空间ID>/pairing */
export interface PairingRequest {
  code: string; // 4～12 位字母数字，大写
  token_hash: string; // token 的 SHA-256 十六进制
}

export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const TASK_TIMEOUT_MS = 10 * 60 * 1000;
/** 守护进程在截止前多久强制结束 */
export const LOCAL_MARGIN_MS = 60 * 1000;

// ───── 校验 ─────

const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isTool = (v: unknown): v is Tool => v === "claude" || v === "codex";

/** 解析守护进程发来的一条消息；不合法返回 null */
export function parseDaemonMessage(raw: string): DaemonToServer | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(v)) return null;
  switch (v.type) {
    case "hello":
      return isTool(v.tool) && typeof v.auto_answer === "boolean" && isStr(v.daemon_version)
        ? { type: "hello", tool: v.tool, auto_answer: v.auto_answer, daemon_version: v.daemon_version, ...(v.inbound === true ? { inbound: true } : {}), ...(v.triage === true ? { triage: true } : {}), ...(v.approval === true ? { approval: true } : {}) }
        : null;
    case "handoff":
      return isStr(v.task_id) && isStr(v.reason) ? { type: "handoff", task_id: v.task_id, reason: v.reason.slice(0, 200) } : null;
    case "accepted":
      return isStr(v.task_id) ? { type: "accepted", task_id: v.task_id } : null;
    case "result": {
      if(v.networked!==undefined && typeof v.networked!=='boolean')return null;
      if (["attachments","imageKeys","fileKeys","fileNames"].some(k=>v[k]!==undefined)) return null;
      const r = v.repo_ref;
      if (!isStr(v.task_id) || !isTool(v.tool) || !isStr(v.text) || !isObj(r) || !isStr(r.branch) || !isStr(r.commit))
        return null;
      if (v.model !== undefined && (!isStr(v.model) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(v.model))) return null;
      if (v.effort !== undefined && (!isStr(v.effort) || !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(v.effort))) return null;
      return { type: "result", task_id: v.task_id, tool: v.tool, text: v.text, repo_ref: { branch: r.branch, commit: r.commit },
        ...(v.networked!==undefined?{networked:v.networked as boolean}:{}),
        ...(v.model ? { model: v.model as string } : {}), ...(v.effort ? { effort: v.effort as string } : {}) };
    }
    case "error":
      if (!isStr(v.task_id) || !(ERROR_CODES as readonly unknown[]).includes(v.code)) return null;
      return {
        type: "error",
        task_id: v.task_id,
        code: v.code as ErrorCode,
        message: isStr(v.message) ? v.message.slice(0, 500) : undefined,
      };
    default:
      return null;
  }
}

export function parseServerMessage(raw: string): ServerToDaemon | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(v) || v.type !== "task") return null;
  if (!isStr(v.task_id) || (v.mode !== "read" && v.mode !== "revise") || !isStr(v.question)) return null;
  if (v.inbound !== undefined && typeof v.inbound !== "boolean") return null;
  if (v.approved !== undefined && (typeof v.approved !== "boolean" || (v.approved && (v.mode !== "read" || v.triage === true)))) return null;
  if (!Array.isArray(v.thread) || !isStr(v.asker_name) || !isStr(v.member_name) || typeof v.deadline !== "number")
    return null;
  return v as unknown as TaskMsg;
}

export const PAIRING_CODE_RE = /^[A-Z0-9]{4,12}$/;
