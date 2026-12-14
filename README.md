# Tic Tac Toe

Tic tac toe on 3×3, four in a row on 4×4 and five on 5×5, against a computer
from Beginner to Master, between two people on one device, or between two
devices, best on the same network. Every game has a seed that can be copied and
played again, ends with an instant replay that can be shared as a link, and
can go on a leaderboard.

Live at <https://oxo.uwuapps.org>. A PWA: once opened, it plays offline.

## What runs where

| Part | Runs on |
| --- | --- |
| `main-site/`, the PWA and its leaderboard API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `oxogame_*` tables | The shared uwuapps Supabase project |
| Network games | Browser to browser over WebRTC. PeerJS's public broker introduces the two devices. When they cannot reach each other directly, the guest retries through Cloudflare's TURN relay, with short-lived credentials from `main-site/api/turn.js` |
| Relay credentials | Cloudflare Realtime TURN, key `CF_TURN_KEY_ID` |

There is nothing on the VPS.

**Privacy.** PeerJS's broker sees both devices' IP addresses while it pairs
them. When the relay is used, Cloudflare also sees both IP addresses and how
much traffic passes, never the moves: the data channel is DTLS encrypted end
to end.

## Layout

```text
README.md
docs/            the specs this is built to
migrations/      SQL to run in the Supabase SQL editor, in number order
scripts/         pre-deploy checks and the game tests
main-site/       the site Vercel deploys, including api/
```

`docs/` holds the specs this is built to: `uwuapps-theme.md`,
`uwuapps-retrofit-time-mode.md`, `update-bar-spec.md`, `STUN-p2p-spec.md` and
`CFTURN-p2p-spec.md`, the relay fallback on top of the STUN one.
`main-site/README.md` covers the app itself.

## First setup

1. Run every file in `migrations/`, in number order, in the Supabase SQL
   editor of the shared uwuapps project. Each is safe to run again. Never
   edit one that has been run; a change is a new numbered file.
2. On the Vercel project (root directory `main-site`), set the variables in
   `main-site/.env.example`: `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, and
   for the relay `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` (a key made under
   **Realtime > TURN Server** in the Cloudflare dashboard; best as team-level
   shared variables linked to each project).
3. Add the relay's rate limit: in the Vercel project, **Firewall > Configure >
   New rule**. If Request Path equals `/api/turn`, then Rate Limit, keyed by
   IP, 30 requests per 60 seconds, action Deny (429). This is the relay's cost
   guard.
4. Add the domain `oxo.uwuapps.org` to the Vercel project.
5. Deploy.

Without the Supabase variables the site still works in full; the API answers
`not_configured` and every game says it is not scored. Without the Cloudflare
ones, `/api/turn` answers 503 and network games stay STUN only, exactly as
before the relay.

## Online matches

"Find a match" (Network, under Host a game) pairs strangers who are searching at the same time, then plays over the usual peer-to-peer pairing (STUN, then the Cloudflare relay).

- A search polls `POST /api/match` (`main-site/api/match.js`, client `js/matchmaking.js`) about every 2 seconds. One queue is shared by every uwugames app, in `uwugames_matchmaking`. Matches are two players.
- Skill first, then anyone: the server works out the player's percentile (0 to 1) from the leaderboard games that browser started (`api/_lib/skill.js`, SQL function `oxogame_match_skill`: computer games and the host side of network games; a network guest's side is not tied to a browser). No history is unrated. The window starts at plus or minus 0.1 and widens to anyone after 30 seconds.
- The longest-waiting player hosts under the code the server gave and their options apply; the guest joins that code, retrying for about 20 seconds while the host registers. A host nobody joins within 30 seconds stops and offers "Search again".
- Migrations to run, in order: `migrations/002_uwugames_matchmaking.sql` (shared, safe to run again) and `migrations/003_oxogame_match_skill.sql`. Until 003 is applied everyone is unrated.
- Manual Vercel Firewall rule: path `/api/match`, keyed by IP, 120 requests per 60 seconds, action Deny.
- Reload: the tab remembers the match in sessionStorage (`oxogame.onlineMatch`, `js/match-resume.js`) for 15 minutes. After a reload the host reopens the same code as an ordinary party (its stored host code is untouched) and the guest rejoins it, retrying for about 20 seconds. A game in progress is not restored; both land in the lobby and the host's next guest starts a new game. Leaving, cancelling or a failed rejoin forgets it, and no search is started.
- Test: `node scripts/test-match.mjs`.

## Live chat

Network games (hosted codes and online matches) have chat, in the lobby and during play.

- Peer to peer only, over the game's own connection, relayed by the host. Nothing is sent to or stored on a server, and it is gone when the game ends.
- Free text up to 140 characters, run through the GFTV word filter (`js/chat-core.js`, the same lists as links.gftv.asia), links shown as `[link]`, plus one-tap quick reactions. The host cleans every message, so a modified guest cannot skip the filter for the other player.
- Host-enforced rate limit: 3 messages in 5 seconds per player, then "Slow down a little."
- Mute a player (this device, this session), and a chat on/off switch in Settings or in the panel (device-wide, key `uwugames.chatOff`). Off hides chat and sends nothing; the host still relays for the other player.
- The host can remove the guest ("Remove" in the chat panel's player list). The guest sees "The host removed you from the game.", the host's code is replaced, and the removed device's peer id is refused meanwhile.
- Kicks also use a hidden random per-browser id (`js/player-id.js`), so a reload does not get round them. The id is not the leaderboard key and never leaves the game connection: it goes only to the host in the guest's hello.
- Test: `node scripts/test-chat.mjs`.

## The relay: cost and emergency stop

Cloudflare bills relayed data sent to clients: the first 1,000 GB a month is
free, then $0.05 per GB. Only games whose direct path failed use it, at about
80 MB per relayed guest-hour. Watch usage under **Realtime** in the
Cloudflare dashboard. To switch the relay off, fastest first:

1. Delete or regenerate the TURN key in the Cloudflare dashboard. Immediate.
   To turn it back on, make a new key, update `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` in Vercel, and redeploy.
2. Set `TURN_DISABLED` to any value in Vercel and redeploy. Keeps the key.
   Remove it and redeploy to turn the relay back on.

Either way games fall back to STUN only. Credentials already handed out keep
working until their 4 hour TTL ends, unless the key is deleted.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks, from the repo root, with Node 20 or later and nothing to
   install:

```text
node scripts/check-sw.mjs          # the worker only activates when asked
node scripts/check-precache.mjs    # everything the app loads works offline
node scripts/check-theme.mjs       # pre-paint script matches js/theme.js
node scripts/check-turn.mjs        # no TURN URL or credential in the site
node scripts/test-ai.mjs           # same seed, same game; Master unbeaten on 3x3; speed
node scripts/test-verify.mjs       # the API's game check and turn times, without a database
```

`test-ai.mjs --matches` also plays each level against the one below it on
every board, which takes a minute or two.

**If you change `js/ai.js`, `js/rules.js`, `js/seed.js`, `js/record.js` or
`js/score.js`,** games played on the old build stop verifying: the API
replays every game with the code it has now. Deploy such changes when a few
failed submissions from open tabs are acceptable.
