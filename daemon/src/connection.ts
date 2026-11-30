/**
 * 到某个空间的 WebSocket 连接：主动外连、指数退避重连、心跳、结果暂存补发。
 * 断线期间完成的结果只暂存在本进程内存里，重连后补发（服务器丢弃已超时的）。
 */
import WebSocket from "ws";
import { parseServerMessage, type DaemonToServer, type HelloMsg, type TaskMsg } from "../../shared/protocol.ts";

export interface ConnectionOptions {
  server: string; // https://<域名>
  spaceId: string;
  token: string;
  hello: () => HelloMsg;
  onTask: (task: TaskMsg) => void;
  log?: (s: string) => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  pingMs?: number;
}

export class SpaceConnection {
  private ws?: WebSocket;
  private outbox: DaemonToServer[] = [];
  private attempt = 0;
  private stopped = false;
  private retryTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private lastPong = 0;
  private o: Required<Omit<ConnectionOptions, "log">> & { log: (s: string) => void };

  constructor(o: ConnectionOptions) {
    this.o = { minBackoffMs: 1000, maxBackoffMs: 60_000, pingMs: 30_000, log: () => {}, ...o };
  }

  get url(): string {
    return `${this.o.server.replace(/^http/, "ws")}/spaces/${encodeURIComponent(this.o.spaceId)}/daemon`;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    this.ws?.close(1000, "bye");
  }

  /** 发送；没连上就暂存（accepted 不暂存，没意义） */
  send(m: DaemonToServer): void {
    if (this.connected) {
      this.ws!.send(JSON.stringify(m));
      return;
    }
    if (m.type === "result" || m.type === "error") this.outbox.push(m);
  }

  sendHello(): void {
    if (this.connected) this.ws!.send(JSON.stringify(this.o.hello()));
  }

  private connect(): void {
    const ws = new WebSocket(this.url, { headers: { authorization: `Bearer ${this.o.token}` } });
    this.ws = ws;
    let unauthorized = false;

    ws.on("open", () => {
      this.attempt = 0;
      this.lastPong = Date.now();
      this.o.log(`已连接空间 ${this.o.spaceId}`);
      ws.send(JSON.stringify(this.o.hello()));
      const pending = this.outbox.splice(0);
      for (const m of pending) ws.send(JSON.stringify(m));
      if (pending.length) this.o.log(`补发 ${pending.length} 条结果`);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastPong > this.o.pingMs * 2.5) {
          this.o.log("心跳超时，重连");
          ws.terminate();
          return;
        }
        ws.send("ping");
      }, this.o.pingMs);
    });

    ws.on("message", (data) => {
      const s = data.toString();
      if (s === "pong") {
        this.lastPong = Date.now();
        return;
      }
      this.lastPong = Date.now();
      const task = parseServerMessage(s);
      if (task) this.o.onTask(task);
    });

    ws.on("unexpected-response", (_req, res) => {
      unauthorized = res.statusCode === 401;
      this.o.log(
        unauthorized
          ? `空间 ${this.o.spaceId} 拒绝连接：还没绑定或 token 无效（运行 quorum login，再在群里发 @Quorum 绑定 配对码）`
          : `空间 ${this.o.spaceId} 连接失败：HTTP ${res.statusCode}`,
      );
      ws.terminate();
    });

    ws.on("error", (e) => this.o.log(`连接错误：${e.message}`));

    ws.on("close", () => {
      clearInterval(this.pingTimer);
      if (this.stopped) return;
      // 未绑定时放慢重试；其余按指数退避加抖动
      const base = unauthorized
        ? this.o.maxBackoffMs / 4
        : Math.min(this.o.maxBackoffMs, this.o.minBackoffMs * 2 ** this.attempt);
      this.attempt++;
      const delay = Math.round(base * (0.8 + Math.random() * 0.4));
      this.retryTimer = setTimeout(() => this.connect(), delay);
    });
  }
}
