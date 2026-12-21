import test from "node:test";
import assert from "node:assert/strict";
import { Rooms } from "../src/rooms.js";
import worker from "../src/worker.js";

function fixture() {
  let now = 1000, alarm = null;
  const contents = new Map(), sockets = [];
  const storage = {
    list: async ({ prefix }) => new Map([...contents].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)])),
    put: async (key, value) => contents.set(key, structuredClone(value)),
    delete: async key => contents.delete(key),
    getAlarm: async () => alarm,
    setAlarm: async time => { alarm = time; },
    deleteAlarm: async () => { alarm = null; }
  };
  let core = new Rooms(storage, () => sockets, () => now);
  const connect = () => {
    const events = [];
    let attachment = { id: crypto.randomUUID(), user: null, room: null };
    const socket = {
      events, send: raw => events.push(JSON.parse(raw)), serializeAttachment: value => { attachment = structuredClone(value); },
      deserializeAttachment: () => structuredClone(attachment), close: () => {},
      take: type => events.findLast(event => event.type === type)?.payload
    };
    sockets.push(socket);
    return socket;
  };
  return {
    connect, get core() { return core; }, get alarm() { return alarm; },
    send: (ws, type, payload = null) => core.message(ws, new TextEncoder().encode(JSON.stringify({ type, payload }))),
    async disconnect(ws) { await core.disconnect(ws); sockets.splice(sockets.indexOf(ws), 1); },
    async restore() { core = new Rooms(storage, () => sockets, () => now); await core.restore(); },
    async advance(ms) { now += ms; await core.expire(); },
    now: () => now
  };
}
const song = { id: "exampleSong", title: "Example", artist: "Artist", duration: 180_000 };

async function room(f) {
  const host = f.connect(), guest = f.connect();
  await f.send(host, "create_room", { username: "Host", avatar_index: 3 });
  const created = host.take("room_created");
  assert.match(created.room_code, /^[A-Z0-9]{8}$/);
  await f.send(guest, "join_room", { username: "Guest", room_code: created.room_code, avatar_index: 4 });
  const request = host.take("join_request");
  assert.equal(request.username, "Guest");
  assert.equal(request.avatar_index, 4);
  assert.equal(guest.take("join_approved"), undefined);
  await f.send(host, "approve_join", { user_id: request.user_id });
  const joined = guest.take("join_approved");
  assert.equal(joined.state.users.length, 2);
  assert.equal(host.take("user_joined").user_id, joined.user_id);
  assert.ok(joined.state.users.every(user => !("token" in user) && !("socket" in user)));
  return { host, guest, created, joined };
}

test("binary JSON room approval, host permissions, playback, buffer, and sync", async () => {
  const f = fixture();
  const { host, guest } = await room(f);
  await f.send(guest, "playback_action", { action: "play" });
  assert.equal(guest.take("error").code, "host_only");
  await f.send(host, "playback_action", { action: "change_track", track_info: song, queue: [song] });
  assert.equal(guest.take("sync_playback").track_info.id, song.id);
  assert.equal(guest.take("buffer_wait").waiting_for.length, 1);
  await f.send(guest, "buffer_ready", { track_id: song.id });
  assert.equal(guest.take("buffer_complete").track_id, song.id);
  await f.send(host, "playback_action", { action: "play", position: 1234 });
  assert.equal(guest.take("sync_playback").server_time, f.now());
  await f.send(guest, "request_sync");
  const sync = guest.take("sync_state");
  assert.equal(sync.position, 1234);
  assert.equal(sync.is_playing, true);
  assert.equal(sync.queue[0].id, song.id);
  await f.send(host, "playback_action", { action: "set_volume", volume: .4 });
  await f.send(guest, "request_sync");
  assert.equal(guest.take("sync_state").volume, .4);
  await f.send(host, "playback_action", { action: "queue_clear" });
  await f.send(guest, "request_sync");
  assert.deepEqual(guest.take("sync_state").queue, []);
});

test("chat, suggestions, host transfer, and removal stay within room", async () => {
  const f = fixture();
  const { host, guest, joined } = await room(f);
  const outsider = f.connect();
  await f.send(guest, "chat", { message: "Hello", reply_to: { username: "Host", message: "Hi" } });
  assert.equal(host.take("chat").message, "Hello");
  assert.equal(outsider.take("chat"), undefined);
  await f.send(guest, "suggest_track", { track_info: song });
  const suggestion = host.take("suggestion_received");
  await f.send(host, "approve_suggestion", { suggestion_id: suggestion.suggestion_id });
  assert.equal(guest.take("suggestion_approved").track_info.id, song.id);
  await f.send(host, "transfer_host", { new_host_id: joined.user_id });
  assert.equal(host.take("host_changed").new_host_id, joined.user_id);
  await f.send(host, "playback_action", { action: "pause" });
  assert.equal(host.take("error").code, "host_only");
  await f.send(guest, "kick_user", { user_id: host.deserializeAttachment().user });
  assert.equal(host.take("kicked").reason, "Removed by host");
  await f.send(host, "request_sync");
  assert.equal(host.take("error").code, "not_in_room");
});

test("reconnect survives hibernation, stale socket cannot control, expired room disappears", async () => {
  const f = fixture();
  const { host, guest, created, joined } = await room(f);
  await f.disconnect(guest);
  assert.equal(host.take("user_disconnected").user_id, joined.user_id);
  assert.ok(f.alarm);
  await f.restore();
  const guest2 = f.connect();
  await f.send(guest2, "reconnect", { session_token: joined.session_token });
  assert.equal(guest2.take("reconnected").state.users.length, 2);
  assert.equal(host.take("user_reconnected").user_id, joined.user_id);
  await f.disconnect(host);
  await f.advance(10 * 60_000 + 10);
  assert.equal(guest2.take("host_changed").new_host_id, joined.user_id);
  const other = f.connect();
  await f.send(other, "reconnect", { session_token: created.session_token });
  assert.equal(other.take("error").code, "session_not_found");
  await f.disconnect(guest2);
  await f.advance(10 * 60_000 + 10);
  assert.equal(f.core.rooms.size, 0);
});

test("pending approval expires and malformed or forged messages do not alter rooms", async () => {
  const f = fixture();
  const host = f.connect(), guest = f.connect();
  await f.send(host, "create_room", { username: "Host" });
  const code = host.take("room_created").room_code;
  await f.send(guest, "join_room", { username: "Guest", room_code: code });
  await f.advance(91_000);
  assert.equal(guest.take("join_rejected").reason, "Join request expired");
  await f.send(host, "approve_join", { user_id: "__proto__" });
  assert.equal(host.take("error").code, "invalid_payload");
  await f.core.message(host, "not JSON");
  assert.equal(host.take("error").code, "invalid_message");
  await f.send(host, "playback_action", { action: "change_track", track_info: { ...song, duration: -1 } });
  assert.equal(host.take("error").code, "invalid_payload");
  assert.equal(f.core.rooms.get(code).track, null);
});

test("buffer timeout unblocks guests and source and invite routes work", async () => {
  const f = fixture();
  const { host, guest, created } = await room(f);
  await f.send(host, "playback_action", { action: "change_track", track_info: song });
  await f.advance(16_000);
  assert.equal(guest.take("buffer_complete").track_id, song.id);
  const invite = await worker.fetch(new Request("https://test.example/listen?code=" + created.room_code), {});
  assert.match(await invite.text(), /vivimusic:\/\/listen\?code=/);
  assert.equal((await worker.fetch(new Request("https://test.example/listen?code=%3Cscript%3E"), {})).status, 400);
  const health = await worker.fetch(new Request("https://test.example/health"), {});
  assert.equal((await health.json()).status, "ok");
});

test("verified Android app links and invitations keep production and development separate", async () => {
  for (const host of ["vivin-sync.jbuilds.workers.dev", "vivin-sync-development.jbuilds.workers.dev"]) {
    const base = "https://" + host;
    const response = await worker.fetch(new Request(base + "/.well-known/assetlinks.json"), {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get("Content-Type"), /application\/json/);
    const [association] = await response.json();
    assert.deepEqual(association.relation, ["delegate_permission/common.handle_all_urls"]);
    assert.equal(association.target.package_name, "com.vivin.vivinext");
    assert.equal(association.target.namespace, "android_app");
    assert.deepEqual(association.target.sha256_cert_fingerprints, ["D0:D2:4D:EA:60:99:62:E1:DE:EC:CA:48:91:FE:8C:8E:40:FE:BE:56:1A:80:AC:10:D9:2E:D9:49:C0:B6:FB:61"]);
    const invite = await worker.fetch(new Request(base + "/listen?code=ABCD2345"), {});
    assert.equal(invite.status, 200);
    assert.ok((await invite.text()).includes("vivimusic://listen?code=ABCD2345&amp;server=" + host));
  }
  const custom = await worker.fetch(new Request("https://example.com/listen?code=ABCD2345"), {});
  assert.ok((await custom.text()).includes('href="vivimusic://listen?code=ABCD2345"'));
});
