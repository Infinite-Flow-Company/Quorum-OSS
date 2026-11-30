/** ~/.quorum/config.toml 的读写。结构见 docs/02 第 9 节。 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { parse, stringify } from "smol-toml";
import type { Tool } from "../../shared/messages.ts";

export interface SpaceSettings {
  work_repo: string; // 修订时用的真实仓库
  granted_dirs: string[]; // 只读时还能读的目录（快照）
  auto_answer: boolean;
}

export interface Config {
  server: string;
  token: string;
  default_tool: Tool;
  network?: boolean; // 本人开关；只读默认联网，修订始终断网
  /** 工具的完整路径；不填就在 PATH 里找（[tools] codex = "/…/codex"） */
  tools?: Partial<Record<Tool, string>>;
  /** 仅由本机拥有者配置，提问内容不能覆盖。 */
  models?: Partial<Record<Tool, { model: string; effort?: string }>>;
  spaces: Record<string, SpaceSettings>;
}

export const quorumHome = () => process.env.QUORUM_HOME || join(homedir(), ".quorum");
export const configPath = () => join(quorumHome(), "config.toml");

export class ConfigError extends Error {}

export function parseConfig(text: string): Config {
  const raw = parse(text) as Record<string, unknown>;
  const server = String(raw.server ?? "").replace(/\/+$/, "");
  const token = String(raw.token ?? "");
  const tool = raw.default_tool ?? "claude";
  if(raw.network!==undefined && typeof raw.network!=='boolean')throw new ConfigError('network 必须是 true 或 false');
  if (tool !== "claude" && tool !== "codex") throw new ConfigError(`default_tool 只能是 claude 或 codex，现在是 ${String(tool)}`);
  const spaces: Record<string, SpaceSettings> = {};
  const rawSpaces = (raw.spaces ?? {}) as Record<string, Record<string, unknown>>;
  for (const [id, s] of Object.entries(rawSpaces)) {
    spaces[id] = {
      work_repo: String(s.work_repo ?? ""),
      granted_dirs: Array.isArray(s.granted_dirs) ? s.granted_dirs.map(String) : [],
      auto_answer: s.auto_answer === undefined ? false : Boolean(s.auto_answer),
    };
  }
  const tools: Partial<Record<Tool, string>> = {};
  const rawTools = (raw.tools ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(rawTools)) {
    if (k !== "claude" && k !== "codex") throw new ConfigError(`[tools] 只能配置 claude 或 codex，现在有 ${k}`);
    if (typeof v !== "string" || !v.trim()) throw new ConfigError(`[tools] ${k} 必须是完整路径`);
    tools[k] = v.trim();
  }
  const models: NonNullable<Config["models"]> = {};
  for (const [name, value] of Object.entries((raw.models ?? {}) as Record<string, unknown>)) {
    if (name !== "codex" && name !== "claude") throw new ConfigError("[models] 只能配置 codex 或 claude");
    if (!value || typeof value !== "object") throw new ConfigError(`[models.${name}] 必须配置 model`);
    const entry = value as Record<string, unknown>;
    if (typeof entry.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(entry.model))
      throw new ConfigError(`[models.${name}] model 必须是有效的模型 ID 或别名`);
    const allowed = name === "codex" ? ["none", "minimal", "low", "medium", "high", "xhigh", "max"] : ["low", "medium", "high", "xhigh", "max"];
    if (entry.effort !== undefined && (typeof entry.effort !== "string" || !allowed.includes(entry.effort)))
      throw new ConfigError(`[models.${name}] effort 不受支持`);
    models[name] = { model: entry.model, ...(entry.effort ? { effort: entry.effort as string } : {}) };
  }
  return { server, token, default_tool: tool, network:raw.network===undefined?true:raw.network as boolean, spaces, ...(Object.keys(tools).length ? { tools } : {}),
    ...(Object.keys(models).length ? { models } : {}) };
}

export function loadConfig(path = configPath()): Config | undefined {
  if (!existsSync(path)) return undefined;
  return parseConfig(readFileSync(path, "utf8"));
}

/** 写回配置（会丢掉注释；只在 login 时调用） */
export function saveConfig(c: Config, path = configPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const header = "# Quorum 守护进程配置。说明见 docs/05-接入指南.md\n# token 是你的守护进程凭证，不要分享。\n\n";
  writeFileSync(path, header + stringify(c) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}
