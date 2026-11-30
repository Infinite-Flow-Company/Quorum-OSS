/**
 * Worker 入口：薄外壳，只做路由、验签解密，立即应答飞书，其余交给空间 DO。
 *   POST /feishu/events/<空间ID>   飞书事件回调
 *   POST /spaces/<空间ID>/pairing  守护进程登记配对码
 *   GET  /spaces/<空间ID>/daemon   守护进程 WebSocket
 *   GET  /healthz
 */
import { parseCallback } from "./feishu.ts";
import { toIncoming } from "./core.ts";
import { spaceConfig, type Env } from "./env.ts";

export { SpaceDO } from "./do.ts";

const SPACE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);

    if (url.pathname === "/healthz") return json({ ok: true });

    // /feishu/events/<空间ID>
    if (req.method === "POST" && parts.length === 3 && parts[0] === "feishu" && parts[1] === "events") {
      const spaceId = parts[2];
      const cfg = SPACE_ID_RE.test(spaceId) ? spaceConfig(env, spaceId) : undefined;
      if (!cfg) return json({ error: "unknown_space" }, 404);
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
      const parsed = await parseCallback(await req.text(), headers, cfg.credentials);
      if (parsed.kind === "reject") {
        console.log(JSON.stringify({ event: "callback.reject", space: spaceId, reason: parsed.reason }));
        return json({ error: parsed.reason }, 401);
      }
      if (parsed.kind === "challenge") return json({ challenge: parsed.challenge });
      const msg = toIncoming(parsed.event);
      if (msg) {
        const stub = env.SPACE_DO.get(env.SPACE_DO.idFromName(spaceId));
        // 立即应答飞书；DO 里的处理只调飞书接口，不等 Agent
        ctx.waitUntil(stub.handleMessage(spaceId, msg).catch((e: unknown) => console.log(JSON.stringify({ event: "do.error", space: spaceId, error: String(e).slice(0, 120) }))));
      }
      return json({});
    }

    // /spaces/<空间ID>/(pairing|daemon)
    if ((parts.length >= 3 && parts.length <= 5) && parts[0] === "spaces" && SPACE_ID_RE.test(parts[1])) {
      const spaceId = parts[1];
      if (!spaceConfig(env, spaceId)) return json({ error: "unknown_space" }, 404);
      const stub = env.SPACE_DO.get(env.SPACE_DO.idFromName(spaceId));
      if (parts[2] === "inbox") return stub.fetch(req);
      if (parts.length > 4) return json({ error: "not_found" }, 404);
      if (parts[2] === "pairing" && req.method === "POST") {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return json({ error: "bad_json" }, 400);
        }
        const r = await stub.pairing(spaceId, body);
        return json(r, r.ok ? 200 : 400);
      }
      if (parts[2] === "daemon") return stub.fetch(req);
    }

    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
