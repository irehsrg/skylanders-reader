# The Browser Can Hear the Portal, But It Can't Speak: Building Portal Tracker

I own a lot of Skylanders figures. Every existing way to track a collection is a manual checklist — PriceCharting, darkSpyro, spreadsheets. Meanwhile the figures themselves are NFC tags, and the Portal of Power they sit on is a USB HID device that will happily tell you exactly what's on it. The tools that *can* read figures (SkyReader, SkyEditGUI) are decade-old desktop apps that are hard to find, hard to run, and scary to recommend to anyone.

So the pitch for Portal Tracker was simple: plug in a portal, open a browser tab, drop figures on it, and watch your collection fill itself in. No install, no account required. WebHID makes this possible — in theory.

**Live:** [skylander-reader.vercel.app](https://skylander-reader.vercel.app) · **Source:** [github.com/irehsrg/skylanders-reader](https://github.com/irehsrg/skylanders-reader)

## The protocol, from verified facts only

The portal enumerates as a generic USB HID device under Activision's vendor ID `0x1430`. Command packets are 32 bytes, first byte an ASCII command character:

- **R** (Ready) — confirms the portal and identifies the model
- **A** (Activate) — turns it on
- **S** (Status) — streamed automatically, ~50×/sec; 2 bits per slot encode presence for up to 16 figures on the tray
- **Q** (Query) — reads one 16-byte block from a figure

The crucial fact that makes a *tracker* (as opposed to an editor) easy: figure identity is unencrypted. Block 1 of sector 0 carries the character ID at offset `0x00` and the variant ID at offset `0x0C`, readable with no AES at all. Editing figure data does require AES-128 — a per-sector key derived per the open-source SkyReader scheme — but identification is just: see figure land, query block 1, look up the pair in a database (seeded from [Texthead1/Skylander-IDs](https://github.com/Texthead1/Skylander-IDs), a 691-entry catalogue).

There's engineering between "protocol documented" and "protocol working," though. The status stream is noisy, so slot transitions are debounced across 5 frames before they count. The variant field's byte order turned out to be ambiguous on real tags, so the lookup tries both endian readings and keeps whichever produces an exact catalogue match. Block 0 — which carries the tag's unique ID, the thing that distinguishes two physical copies of the same figure — occasionally reads back as all zeros, so the reader retries until it gets a real UID rather than recording phantom duplicates.

None of this came from a spec. It came from a real portal on my desk and a lot of hex dumps.

## The wall

Step one of the build plan was deliberately paranoid: prove the connection works on real hardware before building anything else. Good thing, because it didn't.

Detection worked immediately. The portal streamed status packets — I measured ~78 input reports a second — and figures landing and leaving showed up as clean bit transitions. But identification requires *sending* the Query command, and that's where everything died. The first `sendReport()` after plugging in rejected with a generic `NotAllowedError`. Every call after that never settled at all — no resolution, no rejection, no timeout. I watched a promise sit pending for over 45 seconds. `close()` and `open()` didn't reset it; only physically replugging the device did. And `sendFeatureReport()` was a dead end too, because the portal's report descriptor declares no feature reports.

So the browser could hear the portal perfectly, and couldn't say a single word to it.

## The diagnosis

The debugging that followed is the part of this project I'd actually put on a wall (verified on real hardware, June 2026 — console portal `1430:0150`, Windows 11, Chrome).

The portal's descriptor advertises an interrupt OUT endpoint, but the firmware doesn't service it — it STALLs the transfer. The device only accepts commands as a **Set_Report request on the control pipe** (`bmRequestType 0x21, bRequest 0x09, wValue 0x0200`). This is documented behavior in the community's hardware notes ([Skylanders Portal Demystified](https://skylandersnfc.github.io/Docs/Skylanders_Portal_Demystified/)), and it's why every working desktop tool works: they call the Windows API `HidD_SetOutputReport`, which delivers the report via the control pipe. You can see the exact workaround in [SkyDumper's `hid_win.c`](https://github.com/capull0/SkyDumper/blob/master/hid_win.c), which swaps out hidapi's `WriteFile`-based write for precisely that call.

Chromium's Windows backend, meanwhile — `services/device/hid/hid_connection_win.cc` — implements `sendReport()` with `WriteFile` only. Interrupt OUT path, no control-pipe fallback, and evidently no timeout on the path my device takes. Which explains everything I saw: the first write fails fast when the endpoint stalls, and subsequent writes hang forever.

That's the whole story in one sentence: **the device only speaks control-pipe, Chromium on Windows only writes interrupt-OUT, and the failure mode is a promise that never settles.** Native tools solved this years ago; the web platform just doesn't expose the mechanism. I filed it upstream as [Chromium issue 538197145](https://issues.chromium.org/issues/538197145) — reproduction device, exact steps, the suggested fix (fall back to `IOCTL_HID_SET_OUTPUT_REPORT` when `WriteFile` fails, or at minimum reject the promise instead of leaving it pending forever) — because the right long-term fix belongs upstream, not in my app.

## The workaround: Portal Station

I still wanted the product to exist now, so the pragmatic fallback is a tiny local helper — **Portal Station** — that does what the desktop tools do, wired to the web app.

It's a small Node process with a deliberately split personality:

- **Writes** go through `HidD_SetOutputReport`, called directly from JavaScript via [koffi](https://github.com/Koromix/koffi) FFI bindings to `hid.dll`, on a handle opened with `GENERIC_WRITE` only.
- **Reads** stay with `node-hid`, which owns the input stream.

That write-only handle isn't an accident — it's a bug I hit. Opening the FFI handle with read access too creates a second reader that competes with node-hid and starves it of the portal's autonomous status stream. One device, two handles, one direction each.

The helper then bridges to the web app over a WebSocket, and — the detail I'm happiest with — it also serves the built web app itself over `http://localhost:8777`. UI and portal socket are same-origin, so there's no HTTPS/mixed-content problem to explain to anyone; you run one `.bat` file and open one URL. It polls for the portal every couple of seconds so plugging in after launch (or replugging) just works, and it replays current state — connected portal, present figures — to any freshly connected client.

And in the pure-browser case, the app doesn't just break: it detects the hang signature (a write pending with no Ready response by the timeout), falls back to detect-only mode, and puts up a banner explaining exactly what works and why. On portals whose write path Chromium *can* drive, no helper is needed at all.

## Editing figures without eating one

Portal Tracker also edits figures you own — gold, XP, hero points, nickname, factory reset. Writing to a child's irreplaceable Trap Team figure is the kind of feature where the failure mode is a bricked toy, so the write path is built like it expects to fail:

- Before any write, the figure is fully re-read and must match the figure the user thinks they're editing — if it changed on the tray, abort.
- The write planner refuses figures whose checksums it can't reproduce bit-for-bit (traps, Creation Crystals, unknown formats), and there's an in-memory **write self-test** that dry-runs the whole pipeline against the dump before anything touches hardware.
- Writes are ordered data-blocks-first, header-last, so an abort mid-write leaves the old save area intact and active.
- Every block is read back and verified after writing, with retries; a persistent mismatch aborts.
- Block 0 and sector trailers are refused outright, at the lowest layer, no matter what the caller asks for.
- Afterward, the whole figure is dumped again and the checksums verified before the app reports success.

There's also a line the project won't cross, written into the spec from day one: it edits figures you physically own, and it will not support cloning figure data onto blank tags. That's the boundary between a preservation tool and a counterfeiting tool, and it's non-negotiable.

## Specs as ground truth

One meta-lesson from this build. I develop with an AI coding agent, and the single highest-leverage artifact in the repo isn't code — it's the project's CLAUDE.md, which records every hardware fact as either *verified on real hardware* or explicitly untested. When I confirmed the STALL behavior in June 2026, the finding went into the spec in full: which portal, which OS, what fails, what still works, which other portal models were untested and what they were *reported* to do.

The reason is simple: an agent (or a future me) building against USB hardware it can't see will otherwise fill gaps with plausible guesses, and plausible guesses about write paths are how you corrupt someone's figure. Writing down verified facts — and marking the unverified ones as unverified — turned out to be the difference between the agent porting `HidD_SetOutputReport` semantics correctly and it hallucinating a WebHID call that six weeks of my own debugging had already proven impossible. The spec isn't documentation *of* the system; at this point it's part of the system.

## Where it landed

Portal Tracker today: browse and track anywhere with optional accounts and cross-device sync (Supabase; the app merges local and cloud collections by tag UID so nothing is ever lost), scan live on Windows via Portal Station or directly in-browser where WebHID cooperates, edit what you own with the paranoid write path above, and request missing figures through a community-voted queue. Free, open source, MIT.

Until the web platform can speak control-pipe on Windows, the browser can hear the portal but not talk to it — and there's a 200-line localhost helper doing the talking.
