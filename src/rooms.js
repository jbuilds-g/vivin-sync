const GRACE = 10 * 60_000;
const JOIN_TIMEOUT = 90_000;
const BUFFER_TIMEOUT = 15_000;
const MAX_ROOMS = 100;
const MAX_MEMBERS = 24;
const MAX_QUEUE = 300;
const MAX_MESSAGE = 256 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

class ProtocolError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new ProtocolError(code, message); };
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v, max, optional = false) => {
  if (optional && (v === undefined || v === null || v === "")) return null;
  if (typeof v !== "string" || !v.trim() || v.length > max) fail("invalid_payload", "Invalid text");
  return v;
};
const uid = (v) => { if (typeof v !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) fail("invalid_payload", "Invalid identifier"); return v; };
const number = (v, max) => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) fail("invalid_payload", "Invalid number");
  return v;
};
const integer = (v, max) => {
  number(v, max);
  if (!Number.isSafeInteger(v)) fail("invalid_payload", "Invalid integer");
  return v;
};
function track(v) {
  if (!object(v)) fail("invalid_payload", "Invalid track");
  const result = {
    id: str(v.id, 128), title: str(v.title, 512), artist: str(v.artist, 512, true) ?? "",
    album: str(v.album, 512, true), duration: integer(v.duration, 7 * 24 * 60 * 60_000),
    thumbnail: str(v.thumbnail, 2048, true), suggested_by: str(v.suggested_by, 128, true)
  };
  if (encoder.encode(JSON.stringify(result)).byteLength > 4096) fail("invalid_payload", "Track metadata too large");
  return result;
}
function queue(v) {
  if (!Array.isArray(v) || v.length > MAX_QUEUE) fail("invalid_payload", "Queue too large");
  return v.map(track);
}
function username(p) {
  return str(p.username, 80).trim();
}
function avatar(p) {
  return p.avatar_index == null ? 0 : integer(p.avatar_index, 1024);
}
function publicUser(u) {
  return { user_id: u.user_id, username: u.username, is_host: u.is_host, is_connected: !!u.socket, avatar_index: u.avatar_index };
}
function state(r) {
  return { room_code: r.code, host_id: r.host, users: Object.values(r.users).map(publicUser),
    current_track: r.track, is_playing: r.playing, position: r.position,
    last_update: r.updated, volume: r.volume, queue: r.queue };
}
function roomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), n => alphabet[n & 31]).join("");
}
function send(ws, type, payload = null) {
  if (!ws) return;
  try { ws.send(JSON.stringify({ type, payload })); } catch { /* Connection is already closing. */ }
}

export class Rooms {
  constructor(storage, sockets, now = Date.now) {
    this.storage = storage;
    this.sockets = sockets;
    this.now = now;
    this.rooms = new Map();
    this.rates = new WeakMap();
  }

  async restore() {
    this.rooms = new Map([...await this.storage.list({ prefix: "room:" })].map(([key, value]) => [key.slice(5), value]));
    // A deployment can close sockets while room data survives.
    const live = new Set(this.sockets().map(ws => ws.deserializeAttachment()?.id));
    for (const r of this.rooms.values()) {
      let changed = false;
      for (const u of Object.values(r.users)) {
        if (u.socket && !live.has(u.socket)) { u.socket = null; u.expires = this.now() + GRACE; changed = true; }
      }
      for (const [id, p] of Object.entries(r.pending)) {
        if (!live.has(p.socket)) { delete r.pending[id]; changed = true; }
      }
      if (changed) await this.save(r);
    }
    await this.schedule();
  }

  findSocket(id) {
    return id ? this.sockets().find(ws => ws.deserializeAttachment()?.id === id) : null;
  }
  broadcast(r, type, payload, except = null) {
    for (const u of Object.values(r.users)) if (u.user_id !== except) send(this.findSocket(u.socket), type, payload);
  }
  attach(ws, room = null, user = null) {
    ws.serializeAttachment({ id: ws.deserializeAttachment().id, room, user });
  }
  async save(r) {
    await this.storage.put("room:" + r.code, r);
  }
  async schedule() {
    let next = Infinity;
    for (const r of this.rooms.values()) {
      for (const u of Object.values(r.users)) if (!u.socket && u.expires) next = Math.min(next, u.expires);
      for (const p of Object.values(r.pending)) next = Math.min(next, p.expires);
      if (r.buffer) next = Math.min(next, r.buffer.expires);
    }
    const previous = await this.storage.getAlarm();
    if (Number.isFinite(next)) {
      const at = Math.max(this.now() + 1, next);
      if (previous === null || previous !== at) await this.storage.setAlarm(at);
    } else if (previous !== null) await this.storage.deleteAlarm();
  }
  async deleteRoom(r) {
    for (const p of Object.values(r.pending)) {
      const sock = this.findSocket(p.socket);
      send(sock, "join_rejected", { reason: "Room closed" });
      if (sock) this.attach(sock);
    }
    this.rooms.delete(r.code);
    await this.storage.delete("room:" + r.code);
  }
  checkRate(ws) {
    const now = this.now();
    let rate = this.rates.get(ws);
    if (!rate || now - rate.start >= 10_000) { rate = { start: now, count: 0 }; this.rates.set(ws, rate); }
    if (++rate.count > 60) {
      try { ws.close(1008, "Rate limit"); } catch {}
      fail("rate_limited", "Too many messages");
    }
  }
  async message(ws, data) {
    try {
      this.checkRate(ws);
      const size = typeof data === "string" ? encoder.encode(data).byteLength : data.byteLength;
      if (!size || size > MAX_MESSAGE) fail("invalid_payload", "Invalid message size");
      let message;
      try { message = JSON.parse(typeof data === "string" ? data : decoder.decode(data)); }
      catch { fail("invalid_message", "Expected JSON message"); }
      if (!object(message) || typeof message.type !== "string" || (message.payload != null && !object(message.payload))) fail("invalid_message", "Invalid message");
      await this.handle(ws, message.type, message.payload ?? {});
    } catch (e) {
      if (e instanceof ProtocolError) send(ws, "error", { code: e.code, message: e.message });
      else { send(ws, "error", { code: "server_error", message: "Server temporarily unavailable" }); throw e; }
    }
  }

  async handle(ws, type, p) {
    const a = ws.deserializeAttachment();
    if (!a) fail("invalid_session", "Connection is not initialized");
    if (type === "ping") { send(ws, "pong"); return; }
    if (type === "create_room" || type === "join_room" || type === "reconnect") {
      if (a.room) fail("already_in_room", "Leave the current room first");
      if (type === "create_room") return this.create(ws, p);
      if (type === "join_room") return this.join(ws, p);
      return this.reconnect(ws, p);
    }
    const r = this.rooms.get(a.room);
    const u = r?.users[a.user];
    if (!r || !u || u.socket !== a.id) {
      if (type === "leave_room" && r?.pending[a.user]?.socket === a.id) {
        delete r.pending[a.user]; this.attach(ws); await this.save(r); await this.schedule(); return;
      }
      fail("not_in_room", "Join a room first");
    }
    if (type === "leave_room") { await this.remove(r, u); this.attach(ws); await this.schedule(); return; }
    if (type === "request_sync") { send(ws, "sync_state", state(r)); return; }
    if (type === "chat") {
      const message = str(p.message, 4096);
      let reply_to = null;
      if (object(p.reply_to)) reply_to = { username: str(p.reply_to.username, 80), message: str(p.reply_to.message, 4096) };
      this.broadcast(r, "chat", { user_id: u.user_id, username: u.username, message, timestamp: this.now(), reply_to });
      return;
    }
    if (type === "buffer_ready") {
      if (p.track_id !== r.track?.id) return;
      if (!r.buffer) { send(ws, "buffer_complete", { track_id: r.track.id }); return; }
      r.buffer.waiting = r.buffer.waiting.filter(id => id !== u.user_id);
      this.checkBuffer(r);
      await this.save(r); await this.schedule(); return;
    }
    if (type === "suggest_track") {
      if (Object.keys(r.suggestions).length >= 50) fail("room_busy", "Too many pending suggestions");
      const suggestion_id = crypto.randomUUID();
      const suggestion = { suggestion_id, from_user_id: u.user_id, from_username: u.username, track_info: track(p.track_info) };
      r.suggestions[suggestion_id] = suggestion;
      await this.save(r);
      send(this.findSocket(r.users[r.host]?.socket), "suggestion_received", suggestion);
      return;
    }
    if (u.user_id !== r.host) fail("host_only", "Only the host can do that");
    switch (type) {
      case "approve_join": case "reject_join": return this.decideJoin(r, type, p);
      case "kick_user": {
        const target = r.users[uid(p.user_id)];
        if (!target || target.user_id === r.host) fail("invalid_user", "Invalid participant");
        const sock = this.findSocket(target.socket);
        send(sock, "kicked", { reason: str(p.reason, 256, true) || "Removed by host" });
        if (sock) this.attach(sock);
        await this.remove(r, target); await this.schedule(); return;
      }
      case "transfer_host": {
        const target = r.users[uid(p.new_host_id)];
        if (!target?.socket) fail("invalid_user", "Participant is not connected");
        this.changeHost(r, target);
        await this.save(r);
        return;
      }
      case "approve_suggestion": case "reject_suggestion": {
        const id = uid(p.suggestion_id);
        const suggestion = r.suggestions[id];
        if (!suggestion) fail("not_found", "Suggestion expired");
        const reason = type === "reject_suggestion" ? str(p.reason, 256, true) : null;
        delete r.suggestions[id];
        await this.save(r);
        this.broadcast(r, type === "approve_suggestion" ? "suggestion_approved" : "suggestion_rejected",
          type === "approve_suggestion" ? { suggestion_id: id, track_info: suggestion.track_info } : { suggestion_id: id, reason });
        return;
      }
      case "playback_action": return this.playback(r, p);
      default: fail("unknown_message", "Unsupported message type");
    }
  }

  makeUser(ws, p, host = false, id = crypto.randomUUID()) {
    return { user_id: id, username: username(p), avatar_index: avatar(p), is_host: host,
      socket: ws.deserializeAttachment().id, token: crypto.randomUUID(), expires: null };
  }
  async create(ws, p) {
    if (this.rooms.size >= MAX_ROOMS) fail("server_busy", "Too many rooms");
    const u = this.makeUser(ws, p, true);
    let code; do { code = roomCode(); } while (this.rooms.has(code));
    const r = { code, host: u.user_id, users: { [u.user_id]: u }, pending: {}, suggestions: {},
      track: null, playing: false, position: 0, updated: this.now(), volume: 1, queue: [], buffer: null };
    this.rooms.set(code, r);
    this.attach(ws, code, u.user_id);
    await this.save(r);
    send(ws, "room_created", { room_code: code, user_id: u.user_id, session_token: u.token });
  }
  async join(ws, p) {
    const code = str(p.room_code, 8).toUpperCase();
    const r = this.rooms.get(code);
    if (!r || !r.users[r.host]?.socket) { send(ws, "join_rejected", { reason: "Room or host unavailable" }); return; }
    if (Object.keys(r.users).length + Object.keys(r.pending).length >= MAX_MEMBERS) {
      send(ws, "join_rejected", { reason: "Room full" }); return;
    }
    const u = this.makeUser(ws, p);
    r.pending[u.user_id] = { user_id: u.user_id, username: u.username, avatar_index: u.avatar_index,
      socket: u.socket, expires: this.now() + JOIN_TIMEOUT };
    this.attach(ws, code, u.user_id);
    await this.save(r); await this.schedule();
    send(this.findSocket(r.users[r.host].socket), "join_request", publicUser(u));
  }
  async decideJoin(r, type, p) {
    const id = uid(p.user_id), pending = r.pending[id];
    if (!pending) fail("not_found", "Join request expired");
    const sock = this.findSocket(pending.socket);
    const accept = type === "approve_join" && pending.expires > this.now() && sock;
    const reason = type === "reject_join" ? str(p.reason, 256, true) : null;
    delete r.pending[id];
    if (!accept) {
      if (sock) this.attach(sock);
      send(sock, "join_rejected", { reason: reason || "Join request declined or expired" });
      await this.save(r); await this.schedule(); return;
    }
    const u = this.makeUser(sock, pending, false, id);
    r.users[id] = u;
    await this.save(r); await this.schedule();
    send(sock, "join_approved", { room_code: r.code, user_id: id, session_token: u.token, state: state(r) });
    this.broadcast(r, "user_joined", publicUser(u), id);
  }
  async reconnect(ws, p) {
    const token = uid(p.session_token);
    for (const r of this.rooms.values()) {
      const u = Object.values(r.users).find(member => member.token === token);
      if (!u || (!u.socket && u.expires <= this.now())) continue;
      const old = this.findSocket(u.socket);
      if (old && old !== ws) { this.attach(old); try { old.close(1000, "Reconnected elsewhere"); } catch {} }
      u.socket = ws.deserializeAttachment().id; u.expires = null;
      this.attach(ws, r.code, u.user_id);
      await this.save(r); await this.schedule();
      send(ws, "reconnected", { room_code: r.code, user_id: u.user_id, state: state(r), is_host: u.is_host });
      this.broadcast(r, "user_reconnected", publicUser(u), u.user_id);
      if (u.is_host) {
        for (const pending of Object.values(r.pending)) send(ws, "join_request", { user_id: pending.user_id, username: pending.username, avatar_index: pending.avatar_index });
        for (const suggestion of Object.values(r.suggestions)) send(ws, "suggestion_received", suggestion);
      }
      return;
    }
    fail("session_not_found", "Session expired");
  }
  changeHost(r, target) {
    for (const u of Object.values(r.users)) u.is_host = u.user_id === target.user_id;
    r.host = target.user_id;
    this.broadcast(r, "host_changed", { new_host_id: target.user_id, new_host_name: target.username });
    const ws = this.findSocket(target.socket);
    for (const p of Object.values(r.pending)) send(ws, "join_request", { user_id: p.user_id, username: p.username, avatar_index: p.avatar_index });
    for (const s of Object.values(r.suggestions)) send(ws, "suggestion_received", s);
  }
  checkBuffer(r) {
    if (!r.buffer) return;
    r.buffer.waiting = r.buffer.waiting.filter(id => r.users[id]?.socket);
    if (!r.buffer.waiting.length || r.buffer.expires <= this.now()) {
      const track_id = r.buffer.track_id;
      r.buffer = null;
      this.broadcast(r, "buffer_complete", { track_id });
    } else {
      this.broadcast(r, "buffer_wait", { track_id: r.buffer.track_id, waiting_for: r.buffer.waiting });
    }
  }
  async remove(r, u) {
    delete r.users[u.user_id];
    for (const [id, s] of Object.entries(r.suggestions)) if (s.from_user_id === u.user_id) delete r.suggestions[id];
    this.broadcast(r, "user_left", publicUser(u));
    if (!Object.keys(r.users).length) { await this.deleteRoom(r); return; }
    if (r.host === u.user_id) {
      const members = Object.values(r.users);
      this.changeHost(r, members.find(m => m.socket) || members[0]);
    }
    this.checkBuffer(r);
    await this.save(r);
  }
  async disconnect(ws) {
    const a = ws.deserializeAttachment();
    const r = this.rooms.get(a?.room);
    if (!r) return;
    if (r.pending[a.user]?.socket === a.id) {
      delete r.pending[a.user]; await this.save(r); await this.schedule(); return;
    }
    const u = r.users[a.user];
    if (!u || u.socket !== a.id) return;
    u.socket = null; u.expires = this.now() + GRACE;
    this.broadcast(r, "user_disconnected", publicUser(u));
    this.checkBuffer(r);
    await this.save(r); await this.schedule();
  }
  async expire() {
    const now = this.now();
    for (const r of [...this.rooms.values()]) {
      let changed = false;
      for (const [id, p] of Object.entries(r.pending)) {
        if (p.expires > now) continue;
        const sock = this.findSocket(p.socket);
        if (sock) this.attach(sock);
        send(sock, "join_rejected", { reason: "Join request expired" });
        delete r.pending[id]; changed = true;
      }
      for (const u of Object.values(r.users)) {
        if (!u.socket && u.expires <= now) await this.remove(r, u);
      }
      if (!this.rooms.has(r.code)) continue;
      if (r.buffer?.expires <= now) { this.checkBuffer(r); changed = true; }
      if (changed) await this.save(r);
    }
    await this.schedule();
  }
  async playback(r, p) {
    const action = p.action, now = this.now();
    const out = { action };
    const position = () => p.position == null
      ? Math.min(r.track?.duration || Number.MAX_SAFE_INTEGER, r.position + (r.playing ? Math.max(0, now - r.updated) : 0))
      : integer(p.position, 7 * 24 * 60 * 60_000);
    switch (action) {
      case "play": case "pause": case "seek":
        r.position = position(); r.updated = now;
        if (action !== "seek") r.playing = action === "play";
        out.position = r.position;
        if (action === "play") out.server_time = now;
        break;
      case "change_track": {
        const next = track(p.track_info);
        const nextQueue = p.queue == null ? null : queue(p.queue);
        const title = str(p.queue_title, 512, true);
        r.track = next; r.position = 0; r.updated = now; r.playing = false;
        out.track_info = next;
        if (nextQueue !== null) { r.queue = nextQueue; out.queue = nextQueue; }
        if (title !== null) out.queue_title = title;
        r.buffer = { track_id: next.id, waiting: Object.values(r.users).filter(u => !u.is_host && u.socket).map(u => u.user_id), expires: now + BUFFER_TIMEOUT };
        break;
      }
      case "queue_add": {
        if (r.queue.length >= MAX_QUEUE) fail("room_busy", "Queue full");
        const item = track(p.track_info);
        out.track_info = item; out.insert_next = p.insert_next === true;
        if (out.insert_next) r.queue.unshift(item); else r.queue.push(item);
        break;
      }
      case "queue_remove":
        out.track_id = str(p.track_id, 128); r.queue = r.queue.filter(t => t.id !== out.track_id); break;
      case "queue_clear": r.queue = []; break;
      case "sync_queue": {
        const items = queue(p.queue); const title = str(p.queue_title, 512, true);
        r.queue = items; out.queue = items; if (title !== null) out.queue_title = title; break;
      }
      case "set_volume":
        r.volume = number(p.volume, 1); out.volume = r.volume; break;
      case "skip_next": case "skip_prev": break; // The following host track change supplies authoritative state.
      default: fail("invalid_payload", "Unsupported playback action");
    }
    this.broadcast(r, "sync_playback", out);
    if (action === "change_track") this.checkBuffer(r);
    await this.save(r);
    await this.schedule();
  }
}
