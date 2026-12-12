# dba-mcp

> [!NOTE]
> **Looking for the actively maintained version?** This standalone repository is kept for reference and receives only occasional updates. DBA.dk is now built into **[DK-MCP](https://dkmcp.dk)** ([`thrugz/dk-mcp`](https://github.com/thrugz/dk-mcp)) alongside 22 other Danish services (GulogGratis, Aula, Holdsport, Nemlig, Bank, Elpriser, Boligsiden, CVR & more).

MCP server for [DBA.dk](https://www.dba.dk) (Den Blå Avis), the Danish second-hand marketplace, part of Vend.

Let Claude search DBA, research fair prices, write Danish ads from your photos, create private drafts, publish after your yes, and triage buyer messages — **without your DBA login or messages ever leaving your computer**.

- **100% local by default:** Login cookies are encrypted (AES-256-GCM) locally in `~/.config/dba-mcp/session.enc` (key in macOS Keychain, or `0600` key file on Windows/Linux). No password is stored (DBA uses email one-time codes).
- **Human-in-the-loop safety:** Nothing is published, edited, deleted, or sent without a preview and your explicit yes. Paid packages are never ordered.
- **Polite & personal use only:** DBA has no public API and forbids systematic data collection. Requests are serialised with a 1.5 s minimum gap, search results are cached for 5 minutes, and there is no background polling.
- **Hybrid hosting ready:** Includes a **read-only Streamable HTTP mode** (`serve-http`) + `Dockerfile` so you can safely host public search & price checks for Claude Web/Mobile with **zero login and zero user data**.

---

## Quick start (Local — Full features)

Requires **Node.js 22.13+** and any Chromium-based browser (Chrome, Brave, Edge, Vivaldi, or Chromium — auto-detected on macOS, Windows, and Linux).

### Option 1: From source (recommended until published on npm)

```sh
git clone https://github.com/thrugz/dba-mcp.git
cd dba-mcp
npm install
npm run build
node dist/index.js setup --write
```

`setup --write` automatically:
1. Adds `dba` to your Claude Desktop `claude_desktop_config.json` (preserving all existing MCP servers).
2. Prints the one-line command for Claude Code.
3. Opens your browser on `dba.dk` so you can log in with your email + one-time code.

Restart Claude Desktop and you're ready! Omit `--write` if you only want read-only tools.

### Option 2: Claude Code

```sh
# Read-only (search, price checks, view your ads & messages)
claude mcp add dba -- node /path/to/dba-mcp/dist/index.js

# With write tools (draft/publish ads, edit ads, reply to buyers)
claude mcp add dba -e DBA_ENABLE_WRITE=1 -- node /path/to/dba-mcp/dist/index.js
```

### Option 3: One-click Claude Desktop Extension (`.mcpb`)

This repo includes a [`manifest.json`](manifest.json) for Anthropic's Desktop Extension format (`.mcpb`). To build a double-clickable `.mcpb` bundle for non-technical users:

```sh
npm run build
npx @anthropic-ai/mcpb pack
```

Users double-click the resulting `dba-mcp.mcpb` in Claude Desktop, toggle write tools if desired, and ask Claude *"Log me in to DBA"* (`dba_login`) — no terminal required.

---

## Logging in (only needed for your own ads & messages)

Search, listing details, filters, and price checks work **without logging in**.

To manage your own ads or messages, either:
- Ask Claude to call **`dba_login`** (opens your local browser on `dba.dk`), or
- Run `node dist/index.js login` in a terminal.

Useful CLI commands:
- `node dist/index.js status` — check whether your saved session is still valid
- `node dist/index.js logout` — delete the saved encrypted session
- `node dist/index.js setup --write` — configure Claude Desktop + log in (`--no-login` to skip login, `--npx` to configure via `npx -y dba-mcp`)

---

## Tools

| Tool | What it does | Login | Write |
| --- | --- | :---: | :---: |
| `dba_search` | Search Markedspladsen: text, category, price range, condition, private/dealer, for sale/give away/wanted, region or town, new today, sort | no | no |
| `dba_get_listing` | Full listing details: price, condition, attributes, description, town, category, last edited, images | no | no |
| `dba_filters` | Look up category, location, brand, and condition values (with hit counts) for `dba_search` | no | no |
| `dba_price_check` | Median, middle half, and range of comparable asking prices, with examples. Filters out accessories and wanted ads; `mustContain` locks onto one model | no | no |
| `dba_status` | Check whether a local DBA login session is active and whether write tools are enabled | no | no |
| `dba_login` | Open your local browser to log in to DBA.dk and save the encrypted session (local stdio only) | no | no |
| `dba_my_ads` | List your ads by status (`ACTIVE`, `DRAFT`, `EXPIRED`, `DISPOSED`, `ALL`), with highlights for ads expiring within 7 days, hidden, or under review | yes | no |
| `dba_my_ad` | Full details of one of your ads: text, price, dates, statistics (clicks, contacts, favourites, visitors), allowed actions | yes | no |
| `dba_messages` | Your conversations grouped by ad: buyer name, MitID verification, rating, last message, unread count | yes | no |
| `dba_conversation` | Read one conversation in full, oldest first (never marks it as read) | yes | no |
| `dba_send_message` | Preview and send a reply in a conversation | yes | yes |
| `dba_ad_action` | Mark as sold, undo sold, hide from search, show again, or delete | yes | yes |
| `dba_edit_ad` | Preview (with DBA's dry-run validation) and save edits to title, description, or price | yes | yes |
| `dba_draft_ad` | Create or update a private draft (`Kladde`): title, description, price/giveaway, category, category fields, images from local files or a folder, postcode | yes | yes |
| `dba_publish_ad` | Publish a stored draft end-to-end: pick-up only or DBA shipping (*Fiks færdig*, buyer pays freight) + the free Basis package (never buys paid extras) | yes | yes |

Write tools are only registered when `DBA_ENABLE_WRITE=1`. Every destructive or external action previews first and only executes when called again with `confirm: true` after your explicit approval.

---

## Guided Prompts & Skill

- **Prompt `sell_item`**: Price check, category lookup, honest Danish ad text, private draft with your photos, and publish after your yes.
- **Prompt `triage_messages`**: Reviews unread buyer messages (*"er den stadig til salg?"*, offers, pickup questions), flags MitID & rating, and drafts polite Danish replies for one-by-one approval.
- **Skill [`skills/dba-sell`](skills/dba-sell/SKILL.md)**: Full end-to-end selling workflow (including reading your photos to spot model numbers and wear). Copy to `~/.claude/skills/dba-sell` in Claude Code or upload to Claude.

---

## Hosted Read-Only Mode (Hybrid deployment)

Want to let anyone try DBA search and price checks from Claude Web or Mobile **with zero privacy risk**?

Run the stateless read-only Streamable HTTP server:

```sh
node dist/index.js serve-http --port 3000
```

Or deploy anywhere with the included [`Dockerfile`](Dockerfile) (Fly.io, Railway, Scaleway, Render, etc.):

```sh
docker build -t dba-mcp .
docker run -p 3000:3000 dba-mcp
```

**Why this mode is privacy-safe:**
- Exposes **only** `dba_search`, `dba_get_listing`, `dba_filters`, and `dba_price_check` (plus the read-only `sell_item` prompt).
- **Zero login, zero cookies, zero account tools, zero user data stored.**
- Built-in per-IP rate limiting (`DBA_HTTP_RATE_LIMIT`, default 30 req/min) on top of the 1.5 s DBA throttle and 5-minute public cache.
- Endpoints: `POST /mcp` (Streamable HTTP MCP), `GET /health`, `GET /`.

For selling, editing, and buyer messages, users run `dba-mcp` locally so their DBA credentials and private conversations stay on their own device.

---

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DBA_ENABLE_WRITE=1` | off | Register write tools (local stdio only) |
| `DBA_MCP_DIR` | `~/.config/dba-mcp` | Directory for `session.enc` |
| `DBA_MCP_KEY` | macOS Keychain (`dba-mcp`/`session-key`), else `0600` key file | 64-hex-char AES-256-GCM encryption key |
| `DBA_MCP_NO_KEYCHAIN=1` | off | Use a `0600` key file instead of macOS Keychain |
| `DBA_MCP_BROWSER` | auto-detected Chrome, Brave, Edge, Vivaldi, or Chromium | Explicit path to browser executable for `login` |
| `PORT` / `DBA_HTTP_PORT` | `3000` | Port for `serve-http` |
| `HOST` / `DBA_HTTP_HOST` | `0.0.0.0` | Bind host for `serve-http` |
| `DBA_HTTP_RATE_LIMIT` | `30` | Max requests per minute per IP in `serve-http` |
| `DBA_HTTP_CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` header in `serve-http` |

---

## Verification & Design

See [docs/DESIGN.md](docs/DESIGN.md) for the mapped DBA endpoints and architectural decisions. Run `npm run check` to typecheck, run the full unit test suite, and build.

## Licence

MIT, see [LICENSE](LICENSE). Not affiliated with DBA or Vend. Use it for your own account, lightly, and within DBA's terms.
