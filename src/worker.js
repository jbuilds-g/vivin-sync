export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", protocol: "vivin-sync-json-v1" });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket" && url.pathname === "/") {
      return env.SYNC.get(env.SYNC.idFromName("vivin-sync")).fetch(request);
    }
    if (request.method === "GET" && url.pathname === "/listen") {
      const code = (url.searchParams.get("code") || "").toUpperCase();
      if (!/^[A-Z0-9]{8}$/.test(code)) return new Response("Invalid room code", { status: 400 });
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VIVIN Listen Together</title><h1>Listen Together</h1><p>Room: <strong>${code}</strong></p><p><a href="vivimusic://listen?code=${code}">Open VIVIN</a></p><p>Use the same VIVIN Sync server as the host.</p><p><a href="https://github.com/jbuilds-g/vivin-sync">Server source</a></p></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/") {
      return new Response("VIVIN Sync\nSource: https://github.com/jbuilds-g/vivin-sync\n", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  }
};
