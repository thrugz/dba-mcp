# Design notes

Mapped on 01/12 2026 from DBA's own web pages (Vend / FINN "recommerce" platform). All paths are on `https://www.dba.dk`.

## Public (no login)

- **Search**: `GET /recommerce/forsale/search/api/search/SEARCH_ID_BAP_COMMON?<params>` returns `{docs, filters, metadata}`. Params: `q`, `category` (`0.x`), `sub_category` (`1.x.y`), `product_category` (`2.x.y.z`), `price_from`, `price_to`, `condition` (1 new, 2 like new, 3 good, 4 worn; repeatable), `dealer_segment` (1 private, 3 dealer), `trade_type` (1 sale, 2 give away, 3 wanted), `location` (region `0.2000xx` or town `1.2000xx.yyyyyy`; repeatable), `published=1` (today), `sort` (`RELEVANCE`, `PUBLISHED_DESC`, `PRICE_ASC`, `PRICE_DESC`), `page` (max 50). `metadata.paging.last`, `metadata.result_size.match_count`. Sellers use 0 and 123456789 as placeholder prices.
- **Listing**: `/recommerce/forsale/item/<id>`. Declarative shadow DOM (`<template shadowrootmode>`), so the parser unwraps templates. JSON-LD `Product` has price and availability but a truncated description; the full text is `[data-testid=description] .whitespace-pre-wrap p`. Also `[data-testid=object-title]`, `object-address`, `map-link` (lat/lon), `object-info` ("Sidst redigeret"), `w-breadcrumb-item` for the category path, attribute chips in `section[aria-label="Mere information"]`.
- robots.txt allows search and item pages; it disallows the account pages for crawlers, which this does not crawl.

## Account (session cookies, all httpOnly)

- Login is email + one-time code at `login.vend.dk`. `dba-mcp login` uses the installed Chrome via playwright-core with a throwaway profile, waits until `/my-items/api/summary` answers 200, saves the dba.dk cookies encrypted and deletes the profile.
- **My ads**: `GET /my-items/api/summary?limit&offset&facet=ACTIVE|EXPIRED|DISPOSED|ALL&search`, `GET /my-items/api/single?adId=`. Each ad lists the actions DBA allows right now, with method and path.
- **Actions**: `<method> /my-items/api/action<path>` with header `CSRF-Token`, taken from `"csrfToken"` in the `/my-items` HTML. Seen: DISPOSE `PUT /items/<id>/dispose-and-pause`, PAUSE `PUT /items/<id>/pause`, DELETE `DELETE /items/<id>`. The tool picks from the ad's own action list, so names for unhide/republish that differ are reported, not guessed into a request.
- **Editor**: `GET /recommerce/create/api/item/<id>` gives `{data, etag}`. `PUT .../validate` with header `E-Tag` and the data as body is a dry run that returns `violations` (`{type, field, message}`); verified to leave the ad unchanged. Save is `PUT /recommerce/create/api/item/<id>` with `E-Tag` and `{commit: true, data}`; 409 = violations, 412 = stale etag, `requiredVerification` = DBA wants account verification. The web app also sends `itemState`; its value for a published ad was not visible, so it is left out. Verify the first real save.
- **Statistics**: server-rendered `/recommerce/statistics/<id>`; parsed by label ("Klik i alt", "Kontakter", ...).
- **Messages**: keyed on the numeric user id (`"userId"` in the `/my-items` HTML). `GET /messages/api/conversations/users/<uid>/conversationgroups?offset&limit&numberOfConversationsInGroup` lists conversations grouped by ad. `GET .../conversations/<cid>/messages?order=asc&size=50` reads one; it does not mark it read (`PUT .../read` does, and is not used). Send: `POST .../conversations/<cid>/messages` with `{clientMessageId, body, messageType: "textMessage", sent, attachments: []}`; no CSRF header. DBA times here are Copenhagen local without an offset. 403 with code 100/101 means DBA wants MitID verification.

## Decisions

- One request at a time, 1.5 s minimum gap, 5 minute cache for public GETs, backoff on 429/5xx. No background polling or "watch" tool (DBA's terms; BoligPortal v ReData, 2025, on database rights).
- Only `https://*.dba.dk` URLs are ever fetched; item ids are parsed out of URLs, never fetched as given.
- Write tools are opt-in (`DBA_ENABLE_WRITE=1`), annotated destructive, and preview unless `confirm: true`.
- Tests use `node --test` on compiled output, so no native test tooling is needed.
