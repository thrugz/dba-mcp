# dba-mcp

Use [DBA.dk](https://www.dba.dk), the Danish second-hand marketplace, from Claude.

- Search listings and check what things sell for
- See your own ads, their stats and your messages
- Sell something: Claude asks what it is, reads your photos, researches a price, writes the Danish ad and publishes it after your yes

Unofficial, for your own account. Not affiliated with DBA or Vend.

## Install

Needs Node 22.13+ and one of Chrome, Brave, Edge, Vivaldi or Chromium (only for logging in).

```sh
git clone https://github.com/thrugz/dba-mcp.git
cd dba-mcp
npm install && npm run build
```

## Add it to Claude Code

```sh
claude mcp add dba -- node "$PWD/dist/index.js"
```

To also let it change things on your account (messages, ads), add `-e DBA_ENABLE_WRITE=1`:

```sh
claude mcp add dba -e DBA_ENABLE_WRITE=1 -- node "$PWD/dist/index.js"
```

For Claude Desktop, put the same command under `mcpServers` in `claude_desktop_config.json`.

## Log in

Searching works without it. For your own ads and messages:

```sh
node dist/index.js login
```

A browser opens on DBA. Log in as usual with the code DBA emails you; it closes by itself. The session is stored encrypted on your machine. `status` checks it, `logout` removes it.

## Selling with Claude

Copy `skills/dba-sell` to `~/.claude/skills/` (or upload it as a skill in Claude), then say "sell my old lamp" and add photos.

## Safe by default

- Write tools are off unless you set `DBA_ENABLE_WRITE=1`.
- Every change shows a preview first and only happens after you say yes.
- It never buys anything: ads go out with DBA's free package.
- No background polling. It only talks to DBA when you ask, slowly, as DBA's terms require.

## More

- [Tools, settings and status](docs/REFERENCE.md)
- [How it works](docs/DESIGN.md)

## Licence

MIT, see [LICENSE](LICENSE).
