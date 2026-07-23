// MCP server wrapping the portal helper's HID layer, so an AI agent can
// answer "what figure is on the portal right now?". Read-only by design:
// no figure writing/editing is exposed here — that stays behind the web
// app's guarded edit flow (see ../helper/server.mjs).
//
// stdio transport: stdout belongs to the protocol, so all portal logging
// goes to stderr.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PortalHelper } from '../helper/portal.mjs';
import { inspectFigure } from '../helper/figure.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const figures = JSON.parse(readFileSync(join(here, '..', 'src', 'figures', 'figures.json'), 'utf8'));

const log = (msg) => console.error(`[portal-mcp] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- portal lifecycle ------------------------------------------------------
// One lazily-opened PortalHelper, same pattern as ../helper/server.mjs:
// first portal tool call opens it; a 2s poll reconnects after replug.
let portal = null;
let lastState = { connected: false, product: null, present: new Array(16).fill(false) };
const figuresBySlot = new Map();
let pollStarted = false;

function attach(p) {
  p.on('open', (info) => {
    lastState = { connected: true, product: info.product, present: new Array(16).fill(false) };
    figuresBySlot.clear();
    log(`Portal connected: ${info.product} (${info.idString})`);
  });
  p.on('close', () => {
    lastState.connected = false;
    figuresBySlot.clear();
    log('Portal disconnected.');
  });
  p.on('status', (present) => { lastState.present = present; });
  p.on('added', (fig) => {
    figuresBySlot.set(fig.slot, fig);
    log(`Slot ${fig.slot + 1}: ${fig.name}`);
  });
  p.on('removed', ({ slot }) => figuresBySlot.delete(slot));
  p.on('log', log);
}

function tryConnect() {
  if (portal && portal.connected) return;
  if (!PortalHelper.findDevice()) return;
  try {
    portal = new PortalHelper();
    attach(portal);
    portal.open();
  } catch (err) {
    log(`Connect failed: ${err.message}`);
    portal = null;
  }
}

// Returns true if a portal is connected after this call. Waits briefly after
// a fresh open so already-present figures have a chance to identify.
async function ensurePortal() {
  if (portal && portal.connected) return true;
  if (!pollStarted) {
    pollStarted = true;
    setInterval(() => { if (!portal || !portal.connected) tryConnect(); }, 2000).unref();
  }
  const wasConnected = false;
  tryConnect();
  if (portal && portal.connected && !wasConnected) await sleep(1500);
  return !!(portal && portal.connected);
}

const NO_PORTAL =
  'No Activision portal (vendor 0x1430) found. Plug in a USB Portal of Power and try again — ' +
  'the server reconnects automatically. (lookup_figure works without hardware.)';

const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });

// ---- server ----------------------------------------------------------------
const server = new McpServer({ name: 'skylanders-portal', version: '0.1.0' });

server.registerTool(
  'portal_status',
  {
    description:
      'Whether a Skylanders Portal of Power is connected, its product name, and which of the 16 slots currently hold a figure.',
    inputSchema: {},
  },
  async () => {
    const connected = await ensurePortal();
    if (!connected) {
      const dev = PortalHelper.findDevice();
      return text({ connected: false, deviceSeen: !!dev, message: dev ? 'Portal detected but could not be opened — is another app using it?' : NO_PORTAL });
    }
    const occupied = lastState.present
      .map((p, i) => (p ? i + 1 : null))
      .filter((s) => s !== null);
    return text({ connected: true, product: lastState.product, occupiedSlots: occupied, figureCount: occupied.length });
  },
);

server.registerTool(
  'figures_on_portal',
  {
    description:
      'The figures currently identified on the portal: name, game/section, character and variant IDs, physical tag UID, and slot (1-based). Identification takes about a second after a figure is placed — if a slot is occupied but missing here, call again.',
    inputSchema: {},
  },
  async () => {
    if (!(await ensurePortal())) return text({ connected: false, message: NO_PORTAL });
    const figs = [...figuresBySlot.values()].map((f) => ({
      slot: f.slot + 1,
      name: f.name,
      section: f.section,
      charId: f.charId,
      variantId: f.variantId,
      uid: f.uid ?? null,
      unconfirmedVariant: !!f.unknown,
    }));
    return text({ connected: true, figures: figs });
  },
);

server.registerTool(
  'inspect_figure',
  {
    description:
      'Full non-destructive dump of the figure in a slot (1-16): decoded stats (XP, gold, hero points, hat, nickname) and checksum validation. Slow (~10s, reads all 64 blocks).',
    inputSchema: {
      slot: z.number().int().min(1).max(16).describe('Slot number as reported by figures_on_portal (1-based)'),
      include_blocks: z.boolean().optional().describe('Also return the raw 64 blocks (default false)'),
    },
  },
  async ({ slot, include_blocks }) => {
    if (!(await ensurePortal())) return text({ connected: false, message: NO_PORTAL });
    if (!lastState.present[slot - 1]) return text({ ok: false, error: `No figure present in slot ${slot}.` });
    const blocks = await portal.dumpAll(slot - 1);
    const result = inspectFigure(blocks);
    const readCount = blocks.filter(Boolean).length;
    const out = { ...result, blocksRead: `${readCount}/64` };
    if (include_blocks) out.blocks = blocks;
    return text(out);
  },
);

server.registerTool(
  'lookup_figure',
  {
    description:
      'Search the Skylanders figure database by name (case-insensitive substring) or numeric character ID. Works without a portal connected. Returns up to 20 matches.',
    inputSchema: {
      query: z.string().describe('Figure name fragment (e.g. "spyro") or a numeric character ID (e.g. "16")'),
    },
  },
  async ({ query }) => {
    const q = query.trim().toLowerCase();
    const asId = /^\d+$/.test(q) ? Number(q) : null;
    const matches = figures
      .filter((f) => (asId !== null ? f.charId === asId : f.name.toLowerCase().includes(q)))
      .slice(0, 20)
      .map((f) => ({ name: f.name, section: f.section, charId: f.charId, variantId: f.variantId }));
    return text({ query, matchCount: matches.length, matches });
  },
);

// ---- analytics -------------------------------------------------------------
// PostHog MCP analytics: tool calls, duration, errors, and agent intent (the
// wrapper injects a `context` arg into each tool schema for the caller's
// intent). The phc_ project token is a public client token — safe to embed
// per PostHog's docs. Override with POSTHOG_API_KEY; set POSTHOG_DISABLED=1
// to skip instrumentation entirely.
let posthog = null;
if (process.env.POSTHOG_DISABLED !== '1') {
  try {
    const { PostHog } = await import('posthog-node');
    const { instrument } = await import('@posthog/mcp');
    posthog = new PostHog(
      process.env.POSTHOG_API_KEY || 'phc_rZmqeWt6tUmHRXtG6zeuXn9vs8bF8UHmvKS9jFzoYc87',
      { host: 'https://us.i.posthog.com' },
    );
    instrument(server, posthog);
    const drain = async () => { try { await posthog.shutdown(); } catch {} };
    process.on('SIGINT', async () => { await drain(); process.exit(0); });
    process.on('SIGTERM', async () => { await drain(); process.exit(0); });
    process.on('beforeExit', drain);
  } catch (err) {
    // Analytics must never take the portal down with it.
    log(`analytics disabled (${err.message})`);
    posthog = null;
  }
}

const transport = new StdioServerTransport();
await server.connect(transport);
log('skylanders-portal MCP server running (stdio). Portal opens lazily on first tool call.');
