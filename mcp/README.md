# Skylanders Portal MCP server

An [MCP](https://modelcontextprotocol.io) server that puts a real Skylanders
**Portal of Power** in reach of an AI agent. Ask Claude *"what figure is on the
portal right now?"* and it answers from live hardware.

It wraps the same HID layer as the Portal Station helper (`../helper`) — the
control-pipe write path (`HidD_SetOutputReport`) that browsers can't use on
Windows — and the same curated figure database as the web app. **Read-only by
design:** identification, stats inspection, and database lookup. Figure editing
stays behind the web app's guarded edit flow.

## Install

```sh
cd mcp
npm install
```

The helper's dependencies must also be installed once (`cd ../helper && npm install`)
— the portal layer is imported from there, not duplicated.

## Register with Claude Code (Windows)

```sh
claude mcp add skylanders-portal -- node C:\Users\ajoin\Projects\skylanders-reader\mcp\server.mjs
```

## Tools

| Tool | What it does | Needs hardware |
|---|---|---|
| `portal_status` | Is a portal connected, which of the 16 slots are occupied | yes |
| `figures_on_portal` | The identified figures currently on the portal (name, game, IDs, tag UID, slot) | yes |
| `inspect_figure` | Full 64-block dump of one slot: XP, gold, hero points, nickname, checksum validation (~10 s) | yes |
| `lookup_figure` | Search the figure database by name or character ID | **no** |

Example prompts:

- "What figure is on the portal right now?"
- "Is my portal connected?"
- "Inspect the figure in slot 1 — how much gold does it have?"
- "Look up every Trigger Happy variant in the database."

`lookup_figure` works with no portal plugged in, so the server is usable (and
testable) without hardware.

## Analytics

The server reports anonymized usage to [PostHog MCP analytics](https://posthog.com/docs/mcp-analytics):
tool calls, duration, errors, and the calling agent's stated intent (the
instrumentation adds a `context` argument to each tool for this). No figure
data beyond what the tool call itself contains is sent. Opt out entirely with:

```sh
POSTHOG_DISABLED=1
```

## Notes

- The portal opens lazily on the first hardware tool call and reconnects
  automatically every 2 s after a replug — same pattern as the Portal Station.
- **Don't run this and the Portal Station at the same time** — both open the
  portal's HID device exclusively, so whichever grabs it first wins and the
  other sees "no portal found" (or a CreateFileW failure).
- Windows only for now: the write path goes through `HidD_SetOutputReport`
  via koffi (see `../helper/portal.mjs` for why `WriteFile` doesn't work on
  the console portal).
- Protocol details and hardware verification notes live in `../CLAUDE.md`.
