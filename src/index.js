import { DurableObject } from "cloudflare:workers";
export { default } from "./worker.js";
import { Rooms } from "./rooms.js";


export class SyncServer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.tail = Promise.resolve();
    this.rooms = new Rooms(ctx.storage, () => ctx.getWebSockets());
    ctx.blockConcurrencyWhile(() => this.rooms.restore());
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket required", { status: 426 });
    }
    if (this.ctx.getWebSockets().length >= 256) {
      return new Response("Server busy", { status: 503 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: crypto.randomUUID(), room: null, user: null });
    return new Response(null, { status: 101, webSocket: client });
  }

  // Serialize state changes even when Durable Object storage calls yield.
  enqueue(task) {
    const next = this.tail.then(task);
    this.tail = next.catch(() => {});
    return next;
  }
  webSocketMessage(ws, message) {
    return this.enqueue(() => this.rooms.message(ws, message));
  }
  webSocketClose(ws, code) {
    return this.enqueue(async () => {
      await this.rooms.disconnect(ws);
      try { ws.close(code === 1006 ? 1000 : code); } catch {}
    });
  }
  webSocketError(ws) {
    return this.enqueue(() => this.rooms.disconnect(ws));
  }
  alarm() {
    return this.enqueue(() => this.rooms.expire());
  }
}
