# MCP: let your own AI agent make transcripts and chapters (since 26.12.4)

The server speaks the [Model Context Protocol](https://modelcontextprotocol.io) so an AI agent you run (Hermes, Claude, anything that
can be an MCP client) can find episodes that have no transcript or chapters, make them, and save them back. **The server does no
speech recognition or language-model work itself**: your agent brings that. Off by default.

## Turn it on
Set `MCP_ENABLED=true`. The endpoint is `POST {PUBLIC_URL}{BASE_PATH}/mcp` (Streamable HTTP; JSON replies only, no sessions, no
server-pushed stream; `GET` answers 405).

## Sign in
Use a **device token** (`pct_…`, the kind the apps get when you sign in) as `Authorization: Bearer pct_…`. Browser sessions are refused.
A token only ever reaches its own person's library. Treat it like a password; a revoked device stops working at once.

## Tools
| Tool | What it does |
| --- | --- |
| `list_episodes` | Episodes of your subscribed shows, newest first, each with `transcript` and `chapters` = `publisher`, `auto`, `none` or `unchecked`. `scope`: `recent` (7 days, default), `queue`, or `dates` (`from`/`to`, `YYYY-MM-DD`, UTC, inclusive: "go through each day"). `missing`: `either` (default), `transcript`, `chapters`, `any`. `limit` ≤ 100. Private and bootleg-only episodes aren't listed. |
| `get_episode` | Details, plain-text description, and the audio address. |
| `get_transcript` | Read the publisher's or the generated transcript as numbered lines (paged), to base chapters on. |
| `submit_transcript` | Save a transcript: `lines` `[{startMs?, endMs?, speaker?, text}]`, or `text` with `format` (`vtt`, `srt`, `json`, `html`, `text`; WebVTT is detected). Optional `language`, `model`. Refused if the publisher has one. |
| `submit_chapters` | Save 1–200 chapters `[{startMs, title, ad?}]`. Mark an advertisement with `ad: true` (and a title such as `Ad: Sponsor`) so apps can offer to skip it. Refused if the publisher has chapters. |
| `clear_generated` | Delete your generated transcript and/or chapters for an episode. |

## Audio
`get_episode` returns `audio.url`: the server's own `/api/v1/audio/<id>` (Range requests work). Send the **same** `Authorization` header.
The episode's real address is never returned, because private and bootleg feed addresses are secrets.

## Rules
- The publisher's transcript and chapters **always win**; generated ones are only the fallback.
- Generated content is per person (nobody's agent can write into another person's library) and is only valid for the audio file it was
  made from: if the feed later points at a different file it is ignored.
- Up to 5000 episodes of generated content per account; a transcript is at most 20 000 lines (8 MB as text); chapter titles 120 characters.
- Account deletion removes it. Nothing is deployed or sent anywhere by the server.

## Who sees it
`GET /api/v1/episodes/:id/chapters` answers `source: "auto"` and each chapter carries `auto: true` (and `ad: true` for ads) when it falls
back to generated chapters; `GET /api/v1/episodes/:id/transcript` adds `source: "auto"`; `GET /api/v1/episodes/:id` reports
`hasTranscript: true`. Apple TV and the web player read these endpoints and show the chapters like any other. The phone apps read
chapters and transcripts from the feed themselves, so they show these only after an app update that asks the server.

## Try it
```sh
curl -s -X POST "$URL/mcp" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_episodes","arguments":{"scope":"recent"}}}'
```
