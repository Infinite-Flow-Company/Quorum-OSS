import type { SpaceConfig } from "./core.ts";
import type { FeishuCredentials } from "./feishu.ts";

export interface Env {
  SPACE_DO: DurableObjectNamespace<import("./do.ts").SpaceDO>;
  /**
   * 各空间配置（Worker secret，JSON）：
   * { "<空间ID>": { chat_id, repo_url, default_branch, app_id, app_secret, encrypt_key?, verification_token, bot_open_id? } }
   */
  SPACES: string;
  /** 本地测试时指向假的飞书接口；生产留空 */
  FEISHU_BASE?: string;
}

interface RawSpace {
  chat_id: string;
  repo_url: string;
  default_branch?: string;
  app_id: string;
  app_secret: string;
  encrypt_key?: string;
  verification_token: string;
  bot_open_id?: string;
  thread_limit?: number;
}

export function spaceConfig(env: Env, spaceId: string): { space: SpaceConfig; credentials: FeishuCredentials } | undefined {
  let all: Record<string, RawSpace>;
  try {
    all = JSON.parse(env.SPACES || "{}");
  } catch {
    return undefined;
  }
  const s = Object.hasOwn(all, spaceId) ? all[spaceId] : undefined;
  if (!s) return undefined;
  return {
    space: {
      chatId: s.chat_id,
      repoUrl: s.repo_url,
      defaultBranch: s.default_branch ?? "main",
      botOpenId: s.bot_open_id,
      threadLimit: s.thread_limit,
    },
    credentials: {
      appId: s.app_id,
      appSecret: s.app_secret,
      encryptKey: s.encrypt_key || undefined,
      verificationToken: s.verification_token,
    },
  };
}
