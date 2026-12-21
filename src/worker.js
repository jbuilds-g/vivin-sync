const APP_LINKS = [{
  relation: ["delegate_permission/common.handle_all_urls"],
  target: {
    namespace: "android_app",
    package_name: "com.vivin.vivinext",
    sha256_cert_fingerprints: ["D0:D2:4D:EA:60:99:62:E1:DE:EC:CA:48:91:FE:8C:8E:40:FE:BE:56:1A:80:AC:10:D9:2E:D9:49:C0:B6:FB:61"]
  }
}];

const INVITE_HOSTS = new Set([
  "vivin-sync.jbuilds.workers.dev",
  "vivin-sync-development.jbuilds.workers.dev"
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/.well-known/assetlinks.json") {
      return Response.json(APP_LINKS, { headers: { "Cache-Control": "public, max-age=3600" } });
    }
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", protocol: "vivin-sync-json-v1" });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket" && url.pathname === "/") {
      return env.SYNC.get(env.SYNC.idFromName("vivin-sync")).fetch(request);
    }
    if (request.method === "GET" && url.pathname === "/listen") {
      const code = (url.searchParams.get("code") || "").toUpperCase();
      if (!/^[A-Z0-9]{8}$/.test(code)) return new Response("Invalid room code", { status: 400 });
      const server = INVITE_HOSTS.has(url.hostname) ? `&amp;server=${url.hostname}` : "";
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VIVIN Listen Together</title><h1>Listen Together</h1><p>Room: <strong>${code}</strong></p><p><a href="vivimusic://listen?code=${code}${server}">Open VIVIN</a></p><p>Don’t have VIVIN? <a href="https://github.com/jbuilds-g/vivi-next/releases/latest">Download it here</a>.</p><p>Use the same sync server as the host.</p><p><a href="https://github.com/jbuilds-g/vivin-sync">Server source</a></p></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/") {
      return new Response("VIVIN Sync\nSource: https://github.com/jbuilds-g/vivin-sync\n", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  }
};
