# dba-mcp

MCP server (stdio) for [DBA.dk](https://www.dba.dk) (Den Blå Avis), the Danish second-hand marketplace, part of Vend. Search the marketplace, read listings, check what things sell for, and manage your own ads: list them, see their statistics, mark as sold, hide, show again, delete, and edit title, description and price.

DBA has no public API. This uses the same endpoints DBA's own web pages call, for one person, on demand. DBA's terms forbid "regular, systematic or continuous" data collection, so there is no background polling, requests are serialised with at least 1.5 s between them, and search results are cached for 5 minutes.

## Install

```sh
cd ~/Developer/mcp-servers/dba-mcp
npm install
npm run build
```

## Log in (only needed for your own ads)

```sh
node dist/index.js login
```

Your browser (Chrome, Brave, Edge, Vivaldi or Chromium, whichever is installed) opens on DBA's login page with a fresh, throwaway profile. Log in with your email and the code DBA sends, as usual. When DBA shows you as logged in, the session cookies are saved encrypted (AES-256-GCM) in `~/.config/dba-mcp/session.enc`, the key is in the macOS Keychain (item `dba-mcp` / `session-key`), and the browser closes. Nothing is typed for you and no password is stored (DBA has none: it is email code only).

`node dist/index.js status` checks the session; `node dist/index.js logout` deletes it. When DBA ends the session, the tools say so and you run `login` again.

Search, listings and price checks work without logging in.

## Register with Claude Code

```sh
claude mcp add dba -- node ~/Developer/mcp-servers/dba-mcp/dist/index.js
```

With the write tools:

```sh
claude mcp add dba -e DBA_ENABLE_WRITE=1 -- node ~/Developer/mcp-servers/dba-mcp/dist/index.js
```

For Claude Desktop, add the same command to `claude_desktop_config.json` under `mcpServers`.

## Tools

| Tool | What it does | Login |
| --- | --- | --- |
| `dba_search` | Search Markedspladsen: text, category, price range, condition, private/dealer, for sale/give away/wanted, region or town, new today, sort (relevance, newest, price) | no |
| `dba_get_listing` | One listing in full: price, condition and attributes, the seller's description, town, category, last edited, images | no |
| `dba_filters` | Look up category, location, brand and condition values (with hit counts) for `dba_search` | no |
| `dba_price_check` | Median, middle half and range of asking prices for comparable listings, with examples. Leaves out straps, covers, chargers and wanted ads; `mustContain` keeps it to one model | no |
| `dba_my_ads` | Your ads by status: Aktiv, Kladde (drafts), Udløbet, Afsluttet, or all | yes |
| `dba_my_ad` | One of your ads: full text, price, dates, statistics (clicks, contacts, favourites, visitors), allowed actions | yes |
| `dba_messages` | Your conversations grouped by ad: who (MitID verified, rating), last message, unread count | yes |
| `dba_conversation` | One conversation in full, oldest first (does not mark it read) | yes |
| `dba_send_message` | Reply in a conversation (write) | yes |
| `dba_ad_action` | Mark as sold, undo sold, hide from search, show again, delete (write) | yes |
| `dba_edit_ad` | Change title, description or price (write) | yes |
| `dba_draft_ad` | Start or change a private draft of a new ad: title, description, price or give away, category, the category's own fields (brand, condition, ...), images from local files or a folder, postcode. Returns DBA's check and the fields with their allowed values (write, draft only) | yes |
| `dba_publish_ad` | Publish a draft exactly as stored, through DBA's whole flow: delivery (pick-up only by default, or DBA shipping "Fiks færdig" with a package size; the buyer pays the freight), the free Basis package. Never buys a paid package or extra (write) | yes |

Skill: [`skills/dba-sell`](skills/dba-sell/SKILL.md) is the full selling workflow for Claude: what are you selling, add photos (it reads them), researched price, Danish ad, draft, publish after your yes. Copy the folder to `~/.claude/skills/dba-sell` (Claude Code) or upload it as a skill in Claude. The same flow, shorter, is the MCP prompt `sell_item`: questions, price check, category, Danish ad text, draft with photos, publish after your yes.

Write tools are registered only with `DBA_ENABLE_WRITE=1`. `dba_draft_ad` saves a private draft (only you see it, under Kladde; delete it with `dba_ad_action`). The others always preview first: without `confirm: true` they show exactly what will change or be sent (for edits, DBA's own validation runs as a dry run) and change nothing. The server tells the client to set `confirm` only after you said yes to that exact change.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DBA_ENABLE_WRITE=1` | off | Register the write tools |
| `DBA_MCP_DIR` | `~/.config/dba-mcp` | Where `session.enc` lives |
| `DBA_MCP_KEY` | Keychain item `dba-mcp`/`session-key`, created on first login | Session encryption key, 64 hex chars |
| `DBA_MCP_NO_KEYCHAIN=1` | | Use a `key` file (0600) instead of the Keychain |
| `DBA_MCP_BROWSER` | first found of Chrome, Brave, Edge, Vivaldi, Chromium | Path to the browser executable `login` opens |

## Status of the parts

Verified by tests (30, `npm test`): listing page parsing against a real page, search parameter mapping, Danish number and Copenhagen date formatting, price statistics, the cookie jar and encrypted session file, the CSRF-protected ad actions, expired-login detection, the messages list, conversation and send payload, and the new-ad steps (draft, image upload, publish payload, category fields).

Verified live from Node on macOS (01/12 2026): `login` with Brave and `status` (session saved, My items read). Verified live in a browser on a real account (same day): the search API and its filters and sorts, listing pages, the My items list and per-ad data, the statistics page, the messages list and a conversation, the edit dry run (validation returns violations and leaves the ad untouched), and creating a draft, saving its category and reading the category's fields from the editor page.

Verified live on 09/12 2026 with a real ad: draft, image upload, category fields, the commit, the delivery step (pick-up only) and the free package. The delivery and package steps were then added to `dba_publish_ad`; their first run through the tool itself is still to come. DBA shipping was mapped on a throwaway draft (stopped at the package page, nothing ordered, draft deleted); its first real run through the tool is still to come. Not yet verified live: a real save through `dba_edit_ad`, a real `dba_ad_action` (deleting a draft was verified) and a real `dba_send_message`. They follow DBA's own web app code exactly, but run the first one on an ad you don't mind, and check it on dba.dk.

See [docs/DESIGN.md](docs/DESIGN.md) for the endpoints and decisions.

## Licence

MIT, see [LICENSE](LICENSE). Not affiliated with DBA or Vend. Use it for your own account, lightly, and within DBA's terms.
