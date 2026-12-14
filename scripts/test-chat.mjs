#!/usr/bin/env node
// The chat filter, the host's relay and rate limit, and the kick ban list.
// Run: node scripts/test-chat.mjs

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const js = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site", "js");
const { cleanChat, makeRateLimit, CHAT_MAX, QUICK_CHAT } = await import(join(js, "chat-core.js"));
const { makeRelay, makeBanList } = await import(join(js, "chat-host.js"));

assert.equal(cleanChat("hello there"), "hello there");
assert.equal(cleanChat("  lots   of\nspace  "), "lots of space");
assert.equal(cleanChat("   "), null);
assert.equal(cleanChat(42), null);
assert.equal([...cleanChat("x".repeat(500))].length, CHAT_MAX);
assert.ok(!/fuck/i.test(cleanChat("fuuuuck you")));
assert.ok(!/shit/i.test(cleanChat("sh1t happens")));
assert.equal(cleanChat("classic assessment"), "classic assessment");
assert.equal(cleanChat("see https://x.y/z"), "see [link]");
assert.ok(QUICK_CHAT.every((q) => cleanChat(q) === q));

const limit = makeRateLimit();
assert.deepEqual([0, 1, 2, 3].map((i) => limit.allow("a", 1000 + i)), [true, true, true, false]);
assert.equal(limit.allow("b", 1004), true);
assert.equal(limit.allow("a", 7000), true);

// The host's relay: cleaned text, drops, slow-downs per sender.
const relay = makeRelay();
assert.deepEqual(relay.handle("p1", "gg", 0), { action: "relay", text: "gg" });
assert.deepEqual(relay.handle("p1", { x: 1 }, 0), { action: "drop" });
assert.deepEqual(relay.handle("p1", "   ", 0), { action: "drop" });
const filtered = relay.handle("p1", "you bitch", 1);
assert.equal(filtered.action, "relay");
assert.ok(!/bitch/.test(filtered.text));
assert.equal(relay.handle("p1", "again", 2).action, "relay");
assert.equal(relay.handle("p1", "and again", 3).action, "slow");
assert.equal(relay.handle("host", "still fine", 2).action, "relay");
assert.equal(relay.handle("p1", "later", 6000).action, "relay");
relay.forget("p1");

const bans = makeBanList();
assert.equal(bans.has("peer-1"), false);
bans.ban("peer-1");
assert.equal(bans.has("peer-1"), true);
assert.equal(bans.has("peer-2"), false);

// The hidden player id.
const { getPlayerId, validPlayerId } = await import(join(js, "player-id.js"));
const { saveBannedPids, loadBannedPids, clearBannedPids, BANNED_PIDS_KEY } = await import(join(js, "chat-host.js"));
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
};
const id1 = getPlayerId();
assert.ok(validPlayerId(id1));
assert.equal(getPlayerId(), id1);
assert.equal(mem.get("uwugames.playerId"), id1);
assert.notEqual(id1, mem.get("oxogame.clientKey"));
for (const bad of [undefined, null, 42, {}, "short", "x".repeat(65), "has space 12345", "bad/chars!!"]) assert.equal(validPlayerId(bad), null);
assert.equal(validPlayerId("abcd1234-ef"), "abcd1234-ef");
// Junk in storage: a new id is made and stored (fresh module copy, no cache).
mem.set("uwugames.playerId", "junk!");
const fresh = await import(join(js, "player-id.js") + "?junk");
const id2 = fresh.getPlayerId();
assert.ok(fresh.validPlayerId(id2));
assert.equal(mem.get("uwugames.playerId"), id2);

// A banned pid is refused even with a new peer id; a bad pid is ignored.
const pidA = "aaaaaaaa-1111";
const list = makeBanList();
list.ban("peer-1", pidA);
list.ban("peer-9", "bad pid!");
assert.equal(list.refuses("peer-NEW", pidA), true);
assert.equal(list.refuses("peer-NEW", "bbbbbbbb-2222"), false);
assert.equal(list.refuses("peer-NEW", undefined), false);
assert.equal(list.refuses("peer-1", undefined), true);
assert.deepEqual(list.pids(), [pidA]);
const many = makeBanList();
for (let i = 0; i < 60; i++) many.ban("p" + i, "pid-" + String(i).padStart(6, "0"));
assert.equal(many.pids().length, 50);
assert.equal(many.hasPid("pid-000000"), false);
assert.equal(many.hasPid("pid-000059"), true);

// Bans survive a host reload on the same code, and not on another code.
const store = new Map();
const storage = { get: (k) => store.get(k) ?? null, set: (k, v) => store.set(k, v), remove: (k) => store.delete(k) };
saveBannedPids(storage, "ABC123", list.pids());
const again = makeBanList(loadBannedPids(storage, "ABC123"));
assert.equal(again.refuses("peer-NEW", pidA), true);
assert.deepEqual(loadBannedPids(storage, "OTHER1"), []);
store.set(BANNED_PIDS_KEY, "not json");
assert.deepEqual(loadBannedPids(storage, "ABC123"), []);
clearBannedPids(storage);
assert.deepEqual(loadBannedPids(storage, "ABC123"), []);

// The real Host: a banned pid is refused under a new peer id, before it takes
// the incumbent's seat or shows up in a join event.
{
  const { Host } = await import(join(js, "net.js"));
  const fakeLink = (peer) => {
    const sent = [];
    const handlers = {};
    return { peer, open: true, sent, closed: false, on: (e, f) => (handlers[e] = f), send: (m) => sent.push(m), close() { this.closed = true; }, emit: (e, d) => handlers[e]?.(d) };
  };
  const h = new Host({ maxGuests: 1 });
  const joins = [];
  h.addEventListener("join", (e) => joins.push(e.detail.id));
  const connect = (peer, hello) => {
    const l = fakeLink(peer);
    h.bindLink(l);
    l.emit("open");
    l.emit("data", hello);
    return l;
  };
  const good = connect("peer-good", { type: "hello", v: 2, pid: "goodgood-0001" });
  assert.deepEqual([...h.links.keys()], ["peer-good"]);
  h.kick("peer-good");
  assert.equal(good.sent.at(-1).type, "kicked");
  const other = connect("peer-other", { type: "hello", v: 2, pid: "othrothr-0002" });
  assert.deepEqual([...h.links.keys()], ["peer-other"]);
  const back = connect("peer-reloaded", { type: "hello", v: 2, pid: "goodgood-0001" });
  assert.equal(back.sent.at(-1).type, "kicked");
  assert.ok(back.closed);
  assert.equal(other.closed, false, "the banned guest did not push out the seated one");
  assert.deepEqual([...h.links.keys()], ["peer-other"]);
  assert.deepEqual(joins, ["peer-good", "peer-other"]);
  // Silent links never take a seat.
  const quiet = fakeLink("peer-quiet");
  h.bindLink(quiet);
  quiet.emit("open");
  quiet.emit("data", { type: "move", cell: 1 });
  assert.equal(h.links.has("peer-quiet"), false);
  h.close();
}

console.log("test-chat: ok");
