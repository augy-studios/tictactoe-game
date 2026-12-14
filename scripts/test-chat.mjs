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

console.log("test-chat: ok");
