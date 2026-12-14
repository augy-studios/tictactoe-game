// The host's side of live chat, with no DOM and no network so node can test
// it. A guest sends raw text; only the host cleans, rate limits and relays it,
// so a modified guest cannot skip the filter for anybody else.

import { cleanChat, makeRateLimit } from "./chat-core.js";

// handle() says what to do with one message from `senderId`:
//   { action: "drop" }              not a string, or nothing left after cleaning
//   { action: "slow" }              over the limit: tell only the sender
//   { action: "relay", text }       send this cleaned text to everybody
export function makeRelay() {
  const limit = makeRateLimit();
  return {
    handle(senderId, raw, now = Date.now()) {
      if (typeof raw !== "string") return { action: "drop" };
      const text = cleanChat(raw);
      if (text === null) return { action: "drop" };
      if (!limit.allow(senderId, now)) return { action: "slow" };
      return { action: "relay", text };
    },
    forget: (id) => limit.forget(id),
  };
}

// Peer ids the host has removed. They are refused for the rest of the session.
export function makeBanList() {
  const ids = new Set();
  return {
    ban: (id) => ids.add(id),
    has: (id) => ids.has(id),
  };
}
