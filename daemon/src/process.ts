/** 子进程只走 argv/stdin，不拼 shell；到点杀整个进程组，不把 stderr 回传群聊。 */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { TaskError } from "./runner.ts";

export function runProcess(command: string, args: string[], opts: {
  cwd?: string; env?: NodeJS.ProcessEnv; input?: string | Buffer; signal: AbortSignal;
  maxBytes?: number;
}): Promise<Buffer> {
  opts.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd, env: opts.env, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    let size = 0, overflow = false;
    const chunks: Buffer[] = [];
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (child.pid) { try { process.kill(-child.pid, signal); } catch {} }
    };
    const stop = () => {
      kill("SIGTERM");
      killTimer ??= setTimeout(() => kill("SIGKILL"), 1000);
    };
    opts.signal.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (b: Buffer) => {
      size += b.length;
      if (size > (opts.maxBytes ?? 8 * 1024 * 1024)) { overflow = true; stop(); }
      else chunks.push(b);
    });
    // 持续排空，避免 stderr 堵塞；失败只给工具错误码，避免意外泄露凭据或正文。
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input);
    child.on("error", () => finish(new TaskError("tool_failed")));
    child.on("close", (code) => finish(opts.signal.aborted ? new TaskError("expired") :
      code !== 0 || overflow ? new TaskError("tool_failed") : undefined));
    function finish(error?: Error) {
      opts.signal.removeEventListener("abort", stop);
      if (killTimer) clearTimeout(killTimer);
      if (error) reject(error); else resolve(Buffer.concat(chunks));
    }
    if (opts.signal.aborted) stop();
  });
}

export function harnessEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"]
    .filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * 找工具的可执行文件：配置了完整路径就只认它；否则在 PATH 里找。找不到返回 undefined。
 * 守护进程从成员终端启动，PATH 可能和 harness 自己的环境不同（例如 Codex 只装在桌面应用里）。
 */
export function resolveTool(name: string, configured?: string, path = process.env.PATH ?? ""): string | undefined {
  if (configured) {
    const p = configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
    return isAbsolute(p) && executable(p) ? p : undefined;
  }
  for (const dir of path.split(delimiter)) {
    if (dir && executable(join(dir, name))) return join(dir, name);
  }
  return undefined;
}

export const toolMissingHint = (tool: string, configPath: string) =>
  `找不到 ${tool} 命令。请在 ${configPath} 里加上\n\n[tools]\n${tool} = "/完整路径/${tool}"\n\n或者把它装进 PATH（终端里 command -v ${tool} 能找到），再重新运行 quorum run。`;
