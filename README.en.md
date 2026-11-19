# Agent Tree · a mini live tree of every DSH agent

[简体中文](README.md) · English

![Agent Tree: expanded it is a 288px card, collapsed a capsule — and skins really grow outside the dock](docs/assets/screenshot-capsule.png?v=0.1.4)

**Agent Tree** is a small observability plugin for the DeepSeek Harness (DSH) Web UI: a **288px wide floating card**
in a corner that draws `dsh → workspace → conversation → subagent → grandchild` as a live tree with
`git log --graph`-style connectors. Only branches that are **running or scheduled** are shown, so the card stays small;
when nothing is happening it collapses to a **round capsule** — and it never disappears.

It solves one concrete annoyance: with many conversations open you have to click into each one to see what its
subagents are doing. The DSH sidebar lists conversations, not agent lineage. This card shows **who is running,
at which depth, on which model, for how long, and when its next scheduled run fires**.

![Inside the DSH page: a small always-on card in the bottom-right corner, with the sakura branch growing outside the dock (sample data)](docs/assets/screenshot-app.png?v=0.1.4)

## Features

- **The top level is an agent list** — `dsh` (this instance) and the local `claude` / `codex` processes are **siblings**, each expanding its own tree: `dsh → workspace → conversation → subagent → grandchild`, with `├─ └─ │` indentation and `▾ / ▸` collapse.
- **Plugin-dock style window header** — plugin icon + the name **Agent Tree Dock** on the left, a status subline (`1 待处理 · 5 在跑 · 3 定时`) underneath, and three ghost icon buttons on the right: **paint drop** (skins), **spinner** (update check) and **—** (minimise). They sit in a soft grey at rest and only pick up a faint tint on hover.
- **Always-on entry (capsule)** — idle collapses to a round capsule `🌳 Agent Tree Dock 1 待处理 🤖5 ⏰3 ⌃`. Each counter appears only when non-zero: amber `N 待处理` (waiting for your call), green robot `🤖N` (N agents running), monochrome clock `⏰N` (N scheduled tasks). When fully idle it is just icon + name + chevron. Click the capsule (or `Enter` / `Space`) to expand, drag to move; manual collapse wins over auto-expand.
- **Skins (DIY, old-QQ style)** — a little T-shirt button switches skins: **Default / Sakura / Whale girl / Whale girl · chibi / Bamboo grove / Orchid** ship built in, each with card
  surface, header banner, redrawn sakura / whale icons, frame and capsule colours plus dark-mode values. Sakura and Whale girl also carry
  **real transparent illustration assets** (a whole sakura branch, a baby whale in its splash) rendered *outside* the card and *behind* it,
  so they look like they grow out of the dock; the collapsed capsule gets a small sprig too. Adding your own needs no code changes: register
  `--dat-*` variables plus a `decor` image list on `window.__DSH_AGENT_TREE_SKINS__` — see the [skin guide](docs/skins.en.md).
- **Color = depth** — green dot for top-level conversations, blue for level-2 subagents, violet for deeper ones, grey for finished rows.
- **Per-row model chip** (right aligned) — from the session projection `modelSelection` (`next` → `lastUsed`), shortened to `v4.1-flash`; subagents without their own record inherit the parent's (tooltip says so).
- **Multiple local dsh instances** — when you run several `dsh web --port 30xx` at once, sessions live in the other instances
  show up too: one top-level node per instance (`dsh :3083`) labelled with its session / subagent counts, listing only the sessions that
  are **still working** (or waiting for your call) — stale sessions and instances with nothing active are dropped; each row shows how many
  subagents hang off it (`▸` expands them), click to open that instance in a new tab. The host half discovers ports and sessions via
  `ps` + `lsof` on local files, so no cross-instance auth is needed.
- **Alarm clock on loop sessions** — any session driven by a schedule keeps a `⏰` in front of its title, with the countdown to the next run on the right (`8m` / `2h` / `3d`); a round that just fired shows `now` and still keeps the clock, so a running loop never looks like a plain conversation.
- **Scheduled-task countdown** — reads `schedule.catalog()` from Automation tasks (the `remote.schedule` service, with a `ctx.get` fallback while its namespace is not mounted yet); sessions driven by a schedule are listed even while idle, with `⏱8m / ⏱2h / ⏱3d` and a `N running · M scheduled` headline.
- **Sessions that need your call come first** — when an agent asks a question, waits for an approval, or waits for a plan review (`pendingInteraction` = `question` / `approval` / `plan-review`), that row turns **amber**, carries a `待答 / 待批 / 待审` badge and **sorts above running rows**. Previously such a session disappeared because it was no longer running.
- **Local external agent processes, also as a tree** — the plugin's host half exposes a read-only endpoint that finds running **claude / codex CLIs** via `ps` + `lsof` and shows them as **top-level agents next to `dsh`**, with exactly the same row spec; codex rows carry their own sub-conversation tree. Child-process rows (`computer use ×N` / `MCP ×N` / `code mode`) were **removed on request** and are no longer rendered. **Claude Desktop** (`Claude.app`) shows up as a `claude` top-level node while it is open, labeled `Claude 桌面版`, with its helpers not listed as rows. ChatGPT desktop's `Codex Framework` helpers are not mistaken for CLIs, and its resident `codex app-server` backend only shows a row when a rollout was written within the last 10 minutes — the dot follows real activity, so a finished task never hangs around forever.
- **codex rows are named after their own session** — the first *real* user message from the rollout (skipping `environment_context` / `AGENTS.md` injections), e.g. `codex 推进一下能推进的任务…  devline`, falling back to the directory name; processes sharing one cwd claim distinct sessions, so rows never share a name.
- **codex sub-conversations are visible too** — reads codex's own session records (`~/.codex/sessions/**/rollout-*.jsonl`, first `session_meta` line) and rebuilds its subagent threads by `parent_thread_id`, hanging them under the codex row: `● Hubble advance_review_logic running` / `● Carson review_nextarchive_code 16m前`. Local read-only, no network, nothing leaves the machine. (Claude's sidechain layout differs and is not parsed yet.)
- **Click to jump** — `subagentAddress()` + `uiWorkspace.openSession()`, including subagents.
- **Draggable, remembers its position** — stored in `localStorage`.
- **Desktop dock (macOS)** — `npm run dock` moves the **same card** (same components and skins) out of the DSH window: a tiny separate process, transparent, borderless, always-on-top, on every Space — visible no matter which app is frontmost. Rows still open the session in DSH; clicks outside the card fall through to the desktop. The dock page has zero network: data is polled by the shell with a handshake token and injected. See the [desktop dock guide](docs/desktop.en.md).

## Install in 3 minutes

Prerequisites: Node.js `^22.19 or ≥ 24` (same as the DSH runtime), pnpm 10+, DSH `≥ 0.2.0-rc.2 < 0.3` (both `0.2.0-rc.2` and `0.2.1-rc.2` tested).

```sh
# 1) a dedicated profile (or reuse your existing web profile)
dsh --profile agent-tree --from-default-profile web

# 2) install from npm
dsh plugin --profile agent-tree add dsh-plugin-agent-tree

# 3) start
dsh --profile agent-tree --port 13090
```

**Restart `dsh` once after installing** (the host half registers the process endpoint), then hard-refresh the browser (`Cmd/Ctrl + Shift + R`).

```sh
# existing profile
dsh plugin --profile web add dsh-plugin-agent-tree
# from GitHub source
dsh plugin --profile web add "github:yuna78/dsh-agent-tree"
# local development
dsh plugin --profile web add "$PWD"
```

> Details, uninstall and troubleshooting: [docs/install.en.md](docs/install.en.md). What every element means: [docs/manual.en.md](docs/manual.en.md).

## Reading the card

![Collapsed: a round capsule — click to expand; the prominent minimize button sits in the card header](docs/assets/screenshot-capsule.png?v=0.1.4)

| What you see | Meaning |
|---|---|
| `🌳 Agent Tree Dock 1 待处理 🤖5 ⏰3 ⌃` | **collapsed capsule**: icon + name + three counters — `1 待处理` (waiting for you), `🤖5` (5 agents running), `⏰3` (3 scheduled tasks); zero counters are hidden. Click it (or `Enter` / `Space`) to expand, drag to move |
| `● 5 个 agent 在跑 · 2 定时` | 5 sessions/subagents are running; 2 more are schedule-driven (may be idle right now) |
| `▾ ● dsh  2 个 workspace` | one local agent — this DSH instance; workspace count on the right |
| `├─ ▾ proj-alpha  2` | workspace group, count on the right |
| `├─ ▾ ● Refactor billing flow  ⏱8m  v4.1-pro` | top-level conversation running (green), next scheduled run in 8 min, on v4.1-pro |
| `│  ├─ ● Explore repo structure  v4.1-flash  1m5s` | its subagent (blue), running for 1m05s |
| `│  │  └─ ● Run unit tests  v4.1-flash  9s` | grandchild agent (violet) |
| `├─ ● claude  proj-alpha        12m 3%` | a local claude CLI process in `proj-alpha`, 12 min, 3% CPU |
| `会话 6 · 子代理 3 · 运行中 5（live）` | self-check line: sessions / subagents / running; `live` = official realtime status stream |

The card follows the DSH language (English / 简体中文). Every visible string goes through `t()` in `client.js`, and the
dictionaries are registered with the client locale service under the `dsh-agent-tree` namespace, so switching the
language in **Settings → General → Language** updates the card live. The desktop dock shell follows the system
language. Adding a language is one dictionary in `client.js` plus a `locale/<lang>.json` for the plugin page.

Click a row to jump to that session; drag the header to move the card; click `▾/▸` to collapse. Click the **spinner** button in the header to check npm once for the latest release (`latest` is cached for 30 minutes); a small dot appears on the button when an update exists.

## Placement: floating card or sidebar foot

The tree can live in two places, switched by the **sidebar button** in the card header:

- **Floating card** (default) — the 288px card in a corner, draggable, collapsing to a capsule.
- **Sidebar foot** — a compact **Agent Tree** row at the bottom of the left sidebar (next to Settings, like the tether plugin). The card disappears; clicking the row opens a full **page** in the middle of the window (the same modal shape Settings and the tether pairing page use), with the tree, skins and update check. Close it with the × button, `Esc`, or a click on the backdrop; clicking a row opens that session and closes the page. The row copies the live Settings trigger row's classes and icon metrics (the same reference-copy technique as the tether fork), so it matches the sidebar in both wide and rail states instead of carrying custom chrome.

The sidebar-foot row carries the same status as the minimized capsule: a count badge shows waiting sessions (amber), otherwise running agents (green), otherwise scheduled tasks (gray), and the tooltip gives the full `waiting · running · scheduled` summary. The choice is persisted in `localStorage` (`dsh-agent-tree:placement`) and survives reloads; foot mode never floats a card and never opens the page by itself — you open it from the row. The desktop dock shell keeps receiving frames in both modes.

## Skins

![Six built-in skins: default / sakura / whale girl / whale girl · chibi / bamboo / orchid](docs/assets/screenshot-skins.png?v=0.1.4)

Left of the minimise button in the header there is a **palette button**. It opens the built-in skins:

| Skin | Palette | Details |
|---|---|---|
| Default | follows the DSH theme | plain white / dark card, no decoration |
| Sakura | pink + rose | pink banner on the header, sakura icon, rose border / shadow, level-2/3 dots turn pink / violet |
| Whale girl | DeepSeek blue + sea gradient | blue banner, whale icon, blue-tinted text and counters |
| Whale girl · chibi | sky blue + soft pink | hand-drawn chibi girl (twin tails, whale-tail hairpin, sailor collar) **peeks over the top-right corner**, rides on the capsule |
| Bamboo grove | leaf green + bamboo | watercolour bamboo; **two stalks grow out of the left and right edges**, leaves beyond the frame |
| Orchid | lavender + pink | orchid clumps; **one peeks over the top-right, one grows out of the bottom-left** |

The choice is stored in `localStorage: dsh-agent-tree:skin` and the collapsed capsule follows it too (with a small decoration).
To build your own (or just tweak a few colours), register CSS variables plus a `decor` list on `window.__DSH_AGENT_TREE_SKINS__` —
the full variable table, icon / banner / decoration recipes and an example are in the [skin guide](docs/skins.en.md).

## Where the data comes from

Only public client-side UI contracts — no host patching, no database access:

| Info | Source |
|---|---|
| sessions + parent/child | `useSessions()` → `ids / byId` (`parentId`, `origin`) |
| live running state | `useSessionStatus()`; falls back to polling + `$on('api-session/status')` |
| workspace ownership | `ctx.workspaces.list.getSnapshot()` |
| duration / model | `projectionValues.subagentTiming`, `projectionValues.modelSelection` |
| scheduled tasks | `ctx.remote.schedule.catalog()` + `$on('schedule/changed')` |
| jumping | `ctx.sessions.subagentAddress()` + `ctx.uiWorkspace.openSession()` |
| external processes | host half: `GET /local/dsh-agent-tree/processes` |

## External process monitoring: scope and limits

- **Read-only**: `ps -axo pid=,etime=,pcpu=,command=` + `lsof -a -p <pid> -d cwd -Fn`. No signals, no output capture.
- **Real CLIs and the Claude Desktop main process only**: executables with the exact basename `claude` or `codex` are recognized as before; `/Applications/Claude.app/Contents/MacOS/Claude` is recognized as `claude` (desktop), while `Claude Helper` counts as a child only; ChatGPT desktop helper processes are excluded. The resident `codex app-server` backend of ChatGPT / CodexCLI.app is not a "session": it only gets a row when a rollout was written within the last 10 minutes.
- **Endpoint guards**: same-origin, reuses DSH connection auth (401 without a session), GET only (405 otherwise), timeouts on `ps`/`lsof`, 3s cache, max 8 rows; if the `webServer` service is missing it only warns and never blocks DSH startup.
- **Platforms**: macOS / Linux. On Windows the block stays empty (the tree itself still works).
- Disable it by removing the plugin from the profile — the client card simply loses that section.

## Desktop dock: out of the DSH window (macOS)

A web page cannot paint outside the browser viewport, so the card — however small — stays a
"widget inside a window". The desktop dock gives it a home of its own, using the same approach
as the dsh-maoxuan-pet desktop pet: a transparent, borderless, always-on-top small process
(AppKit + WKWebView) that runs the **same MiniInner components and skins** — the in-page card
and the docked card are one thing arranged twice.

```sh
npx -p dsh-plugin-agent-tree dsh-agent-tree-dock   # one command; builds on first run (no 3rd-party deps)
```

- **One snapshot per second**: the browser card POSTs a pruned render snapshot to the host; the
  shell polls it with a handshake token (`~/.dsh/agent-tree-dock-<port>.json`, 0600) and injects
  it into the dock page — **the dock page touches no network at all**;
- **Rows jump back to DSH**: clicking a row queues an action at the host; the next publish
  response carries it back to the browser, which runs `openSession` while DSH comes frontmost;
- **Clicks outside the card fall through**: only the card / pill / menu rects are clickable,
  everything else is "air";
- The snapshot is one latest frame in host memory — nothing on disk, nothing off the machine;
  with the browser page closed the dock dims to an offline state after 30 seconds.

Details, interaction and troubleshooting tables: [docs/desktop.en.md](docs/desktop.en.md)
(Chinese: [docs/desktop.md](docs/desktop.md)); build notes in [desktop/README.md](desktop/README.md).

## Compatibility

| Item | Range |
|---|---|
| DSH | `>= 0.2.0-rc.2 < 0.3.0` (tested on `0.2.0-rc.2` and `0.2.1-rc.2`, Web profile; covers the whole 0.2.x prerelease line) |
| Node.js | `^22.19.0 \|\| >= 24.0.0` |
| Platform | DSH Web (client seat `shell.overlay`); process block macOS/Linux; desktop dock macOS |

## Development

```sh
npm test                              # unit tests (tree / model / schedule / process parsing / dock bridge)
npm run verify                        # package contract + seats + data sources + privacy + tests
npm run dock:build                    # build the desktop shell into desktop/build/ (not in git, not in the npm package)
node scripts/build-public-bundle.mjs  # whitelisted public copy with a privacy scan
```

Editing `client.js` needs only a hard refresh; editing `index.js` (host half) needs a `dsh` restart.

## License

[MIT](LICENSE)
