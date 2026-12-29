# Patchcast Sync API, version 1

Base: `<server><BASE_PATH>/api/v1`. JSON, UTF-8, times in epoch **milliseconds**. Errors: `{"error": "code", "message": "text"}`.
`GET /status` (no auth) → `{name:"Patchcast Sync", version, api:1, setupRequired:false, registrationOpen:false, passwordLogin:false, oidc: {enabled:true, providerName}}`;
`GET /server-info` answers the same (404 before 0.7). Since 0.8 the three flags are always `false` and `oidc.enabled` is always `true`; they stay in the answer for
installed apps (`passwordLogin: false` = hide the password form). Incompatible changes get a new `/api/vN`.

## Authentication
Signing in only works through the server's OpenID Connect provider (0.8: there are no passwords). The provider decides who may sign in; the server
creates an account at a person's first sign-in (unless `OIDC_AUTO_CREATE=false`). Identity is the provider's issuer + `sub`.

| | |
|---|---|
| Apps | Browser flow below → `POST /auth/oidc/exchange` → `{token, deviceId, user, version}`. Then `Authorization: Bearer pct_…`. 401 = revoked: sign in again |
| Browsers | Navigate to `<server>/auth/oidc/login?returnTo=/path`; returns with an `HttpOnly` session cookie. `GET /me` → `{user, deviceId, csrf, …}`; send `X-CSRF-Token` on every non-GET |
| Both | `GET /me`, `POST /auth/logout` (revokes the calling device), `GET /devices`, `PATCH /devices/:id {name}`, `DELETE /devices/:id` (an app may only delete itself) |
| Both (0.10+) | `DELETE /me {confirm: "<user name>"}` deletes the account and everything stored for it (devices, sessions, the identity link, subscriptions, positions/history, queue, settings, ratings) → `{deleted: true}`. Errors: `400 confirm_required`; `403 reauth_required` (browser session older than 15 min: sign in again first); `409 last_admin` (the only administrator while other accounts exist). The provider's own account is never touched |
| Browser only | `GET /me/account` → `{username, displayName, isAdmin, sessionVia, oidc:{providerName, issuer}, identity:{username, email, linkedAt, lastLoginAt}}`. `POST /auth/logout {provider: true}` → `{endSessionUrl}` |
| Admin, browser only | `GET /users` → `{autoCreate, providerName, users:[{id, username, displayName, isAdmin, oidc, email, lastLoginAt, podcasts, createdAt}]}` (`oidc: false` = account from 0.7 without an identity, can't sign in), `DELETE /users/:id` |

Removed in 0.8 (404): `POST /auth/login`, `POST /auth/device`, `POST /auth/setup`, `POST /auth/register`, `POST /me/password`, `POST /users` (creating a user with a password), `POST`/`DELETE /me/oidc/link`.

### App sign-in
Open in a browser (Custom Tab / `ASWebAuthenticationSession`)
`<server>/auth/oidc/app?device_name=…&code_challenge=<S256>&code_challenge_method=S256&state=<8-128 chars>&redirect_uri=patchcast://sync-callback`.
It ends at `patchcast://sync-callback?code=…&state=…` or `?error=access_denied|not_allowed|no_account|setup_first|expired|provider_unreachable|failed&state=…`
(`setup_first`: the server has no administrator yet and this person may not be the first, see the README's "First administrator").
Then `POST /auth/oidc/exchange {code, code_verifier}` → `{token, deviceId, user, version}`. The code lives 2 minutes and works once; a wrong verifier destroys it.
Ignore links whose `state` isn't yours.

### Device pairing (after 0.10.1, for TVs and other devices without a sign-in browser)
Like the OAuth device authorization grant (RFC 8628). No sign-in browser is needed on the device.
1. Device: `POST /auth/pair/start {deviceName}` (no auth) → `{pairCode, userCode:"BCDF-GHJK", verifyUrl, verifyUrlComplete, expiresIn:600, interval:5}`.
   Show `userCode` and `verifyUrl` big, and a QR code of `verifyUrlComplete` (it has the code filled in). Keep `pairCode` secret. 30 starts per address per 15 min.
2. Person: opens `verifyUrl` (the web player's `/pair` page), signs in, checks the device name and allows or declines. Clients can do the same with their own credentials:
   `GET /pair/:userCode` → `{userCode, deviceName, createdAt, expiresAt}` (`404 not_found` = wrong, expired or already decided; codes are case- and dash-insensitive;
   30 wrong codes per account per 15 min → `429`), then `POST /pair/:userCode/approve` → `{ok, deviceName}` or `POST /pair/:userCode/deny`.
3. Device: `POST /auth/pair/poll {pairCode}` every `interval` seconds → `{status:"pending"}`, then once `{status:"approved", token, deviceId, user, version}`
   (same as the app sign-in exchange; use the token as `Authorization: Bearer`). Errors: `429 slow_down` (polled too fast; wait `Retry-After`),
   `403 denied` (declined), `400 expired` (unknown, expired or already used: start again).
Codes live 10 minutes and only in the server's memory: after a server restart the device starts again. The device appears in `GET /devices` as an app token.

429 responses carry `Retry-After`. Non-GET requests from another origin are refused.

## Identity
- **Feed**: URL without scheme, `www.`, host case and trailing slash.
- **Episode**: feed + GUID. If the server doesn't know that GUID but knows the enclosure URL (exactly, or uniquely ignoring scheme and query string), the matching
  episode's GUID is used. Without a GUID the enclosure URL is the GUID. Clients should match pulled records the same way.

## Revisions
Each user has a counter that increases with every stored change; each record carries the `rev` of its last change. A client remembers one number.

### `GET /sync?since=<rev>[&limit=1000][&feed=<url>]`
```json
{ "rev": 124, "hasMore": false, "serverTime": 1795557833945, "deviceId": "you",
  "subscriptions": [{"feedUrl","title","settings":{"speed":1.2,"priority":3,"autoQueue":null,"exclude":false},"deleted":false,"addedAt","rev","updatedAt","deviceId"}],
  "episodes": [{"feedUrl","guid","enclosureUrl","title","pubDate","played","positionMs","positionAt","durationMs","lastPlayedAt","completedAt","rev","updatedAt","deviceId","deviceName"}],
  "queue": [{"feedUrl","guid","enclosureUrl","title","auto","addedAt"}] ,
  "settings": [{"key","value","changedAt","rev","updatedAt","deviceId"}],
  "bookmarks": [{"id","feedUrl","guid","positionMs","note","deleted","changedAt","rev","…"}],
  "latest": { "…the most recently played unfinished episode, on any device…" } }
```
- Continue with `since = rev` until `hasMore` is false, and only store `rev` after applying the page.
- `queue` is the whole ordered list when any of it changed since `since`, else `null`.
- Unsubscribed podcasts come as tombstones (`deleted: true`). Records you pushed yourself also come back: ignore those with unpushed local changes.
- `feed=` limits the answer to one podcast (after subscribing to it). Don't store that `rev`. It has no `settings`.
- `settings` (0.10+, absent before): the user's settings changed since `since`; `value: null` = back to the default.

### `POST /sync`
```json
{ "pushId": "uuid", "clientTime": 1795557833000, "mode": "merge",
  "episodes": [{"feedUrl","guid","enclosureUrl","title","pubDate","durationMs",
                "played": true, "explicitUnplayed": false, "playedChangedAt": 0, "completedAt": 0,
                "positionMs": 0, "positionChangedAt": 0, "lastPlayedAt": 0}],
  "subscriptions": [{"feedUrl","title","deleted": false,"changedAt": 0,"settings": {},"settingsChangedAt": 0}],
  "queue": {"base": [{"feedUrl","guid"}], "items": [{"feedUrl","guid","enclosureUrl","title","auto","addedAt"}], "replace": false},
  "live": {"feedUrl","guid","enclosureUrl","title","positionMs","durationMs","playing": true},
  "settings": [{"key": "skipBackSec", "value": 15, "changedAt": 0}] }
```
Everything is optional. → `{rev, serverTime, episodes, subscriptions, queue, settings, skipped, duplicate?}` (counts of applied and unchanged records).
A push is one transaction: if any record is invalid, nothing is stored (400).
Limits: 5000 episodes, 2000 subscriptions, 200 settings (500 stored per user), 8 MB.

- **Idempotent.** Merging the same record twice changes nothing. A repeated `pushId` (kept 14 days) returns the first answer without applying anything. Persist
  the request before sending and repeat it verbatim after a lost response.
- **Clocks.** Times of change are the client's clock. The server adds `now − clientTime`, so a wrong clock doesn't matter, and caps them at its own now.
  Time 0 or 1 means "long ago" and loses to anything.
- **`mode: "force"`**: every change counts as made now ("this device wins").

### Merge rules
| | |
|---|---|
| Played | `played: true` is sticky. It is only undone by `played: false` with `explicitUnplayed` **and** a strictly newer `playedChangedAt`. After such an unplay, an older played event stays ignored |
| Position | Newest `positionChangedAt` wins, backwards too. Equal times: the larger position |
| Skew guard | A backwards move of < 15 s from a *different* device within 60 s of the stored time is ignored (it's noise, not a rewind) |
| Last played | `lastPlayedAt` counts when sent with a position > 0 or (0.10+) with `played: true`; the newest is kept |
| Finishing | Resets the position to 0. Progress from before the finish can't undo it. Progress after it is a replay and leaves `played` set |
| Subscription | Newest `changedAt` wins between subscribed and deleted; a tie keeps the subscription. Pushes without `deleted` never resurrect one |
| Podcast settings | Newest `settingsChangedAt` wins; only the keys sent are changed |
| User settings | Per key: newest `changedAt` wins, a tie keeps the stored value (`mode: "force"` wins ties) |
| Queue | Three-way: the difference between `base` (the list as you last synced it) and `items` is applied to the server's current list, so concurrent adds, removals and moves combine. Items finished elsewhere aren't re-added automatically. Finishing an episode or unsubscribing removes it. Removed items stay as tombstones on the server. Leave items you can't show out of `base`: the server keeps them |

### Ratings (0.10+)
A personal thumbs up (`1`) / down (`-1`) / none (`0`) per podcast, keyed by feed, so it outlives unsubscribing and is there
again after resubscribing. Push `ratings: [{feedUrl, rating, changedAt}]`; newest change per feed wins (ties keep the stored one,
`force` wins ties); any other value refuses the push. Pull returns `ratings: [{feedUrl, rating, changedAt, rev, updatedAt, deviceId}]`
(not in `feed=` pulls). Web: `rating` in `/library` and `/podcasts/:id`; `PUT /podcasts/:id/rating {rating}`.

### Bookmarks (26.12.1+)
A bookmark is a position in an episode with an optional note. Push `bookmarks: [{id, feedUrl, guid, enclosureUrl, title, positionMs,
note, createdAt, changedAt, deleted}]`: `id` is 1–64 letters, digits, `_` or `-`, made up by the app that creates it (a UUID);
`positionMs` ≥ 0; `note` text up to 2000 characters (`""` = none). The episode is identified like positions (feed + GUID, else the
enclosure). Per bookmark the newest `changedAt` wins (ties keep the stored one, `force` wins ties); `deleted: true` is a tombstone
(the note is emptied) that an older edit can't bring back. A wrong record refuses the push. At most 2000 per push and 20 000 per user.
Pull returns `bookmarks: [{id, feedUrl, guid, enclosureUrl, title, positionMs, note, createdAt, changedAt, deleted, rev, updatedAt,
deviceId}]` (not in `feed=` pulls). The push answer counts them in `bookmarks`; a server before 26.12.1 has no such count (it ignores
the field), so apps keep their bookmarks unconfirmed and push them again once the server knows them.
Web: `GET /api/v1/bookmarks[?episode=<id>]`, `POST /api/v1/episodes/:id/bookmarks {positionMs, note}`, `PUT /api/v1/bookmarks/:id {note}`,
`DELETE /api/v1/bookmarks/:id`.

### Nearly finished, abandoned (0.10+)
An unplayed episode with less than 5 minutes left whose last position (a pause, stop or the last progress while playing) is at least
10 minutes old is marked played by the server, as a finish (position 0, out of the queue, `completedAt` = that position time + 10 min,
`deviceId: null`). Checked every minute and before every pull, so any progress pushed from any device restarts the 10 minutes. Only
positions stored after the server was upgraded to 0.10 count. Apps apply the same rule locally when there is no server.

### Settings (0.10+)
Settings that follow the user to every device. Things that belong to one device (Wi-Fi only, battery/charging, refresh
interval, notifications, storage, the device's name) are never sent. A key this device has never agreed with the server
about (first sync, an upgrade from an app before 0.10) should be pushed with `changedAt: 1` ("long ago"), so a value
another device already stored wins and the server only takes yours when it has none.

| Key | Value | Default |
|---|---|---|
| `defaultSpeed` | number 0.5–3 (2 decimals) | 1 |
| `skipBackSec` / `skipForwardSec` | integer 5–120 / 5–300 | 10 / 30 |
| `autoQueueEnabled` | boolean: add new episodes to Up Next | true |
| `autoQueuePosition` | `"FRONT"` or `"BACK"` | `"BACK"` |
| `trackButtons` | `"CHAPTERS_THEN_SECONDS"`, `"SECONDS"` or `"EPISODES"`: what next/previous on headphones, Bluetooth and car buttons do (a chapter if the episode has them, else the skip seconds; always the skip seconds; or the previous/next episode). Since 26.12.5 (server), phones from 26.12.13 | `"CHAPTERS_THEN_SECONDS"` |
| `newEpisodeTimeoutDays` | integer 0–365 (0 = never) | 14 |
| `autoDownloadEnabled` | boolean (the rule syncs; each device downloads for itself, files never sync) | true |
| `retentionMode` | `"KEEP_ALL"`, `"KEEP_LATEST"`, `"DELETE_PLAYED"` | `"KEEP_LATEST"` |
| `retentionKeep` | integer 1–100 (for `KEEP_LATEST`) | 3 |
| `themeMode` | `"SYSTEM"`, `"LIGHT"`, `"DARK"` | `"SYSTEM"` |
| `dynamicColor` | boolean (Android's Material You colours; other apps ignore it) | true |
| `downloadWhileStreaming` | boolean: an episode played without a download is downloaded in the background (per device Wi-Fi rules) and playback continues from the file | true |
| `shuffleWhenQueueEnds` | boolean: when Up Next runs out, play random episodes of subscribed podcasts; episodes not heard in the last 30 days are 4× as likely | false |
| `accentColor` (0.12+) | id (1–64 letters, digits, `.`, `_`, `-`): the Apple apps' accent colour (`indigo`, `blue`, `teal`, `green`, `purple`, `pink`, `red`, `orange`, `graphite`). Android and the web player don't use it | `"indigo"` |
| `trimSilence` (0.13+) | boolean: Smart Speed, shorten silences while playing (each show can override it) | false |
| `voiceBoost` (0.13+) | boolean: Voice Boost, level the volume so quiet voices are easier to hear (each show can override it) | false |
| `shakeToExtendSleep` (26.12.2+) | boolean: on phones, shaking adds 5 minutes in the sleep timer's last minute and just after it stopped playback. Older servers store it like any other key | true |
| `playlist.<id>` (0.13+) | a playlist (see Playlists below); `null` = deleted | none |
| `appIcon` (0.12+) | id as above: the app icon, the same ids on every platform (`default`, and today the placeholders `test1`, `test2`). Not on Mac, Apple TV or the web | `"default"` |

`accentColor` and `appIcon` are opaque to the server. An app applies only an id it knows and otherwise keeps the colour or icon it
has (a newer app's choice, or one that only exists on another platform), without pushing its own value back over it. Servers before
0.12 store them like any other key.

#### Playlists (0.13+)
A playlist is a saved view of the library. Each one is its own setting, `playlist.<id>` (`<id>`: 1–55 letters, digits, `_`, `-`,
made up by the app that creates it), so edits to different playlists on different devices never clash; per playlist the newest change
wins, and `null` deletes it. Value (JSON, at most 4 KB, so it also fits on servers before 0.13):
`{"name": "Short ones", "sort": "newest"|"oldest"|"shortest"|"longest", "autoQueue": false, "rules": {"unplayedOnly": true,
"downloadedOnly": false, "podcasts": [feedUrl…] (empty or absent = every show), "minMinutes": null, "maxMinutes": 30,
"maxAgeDays": 14, "medium": "audio"|"video"|null}}`. Only `name` (1–80 characters) is required; a missing rule doesn't filter.
`maxAgeDays` counts from the publication date; `medium` is the episode's file type (video/… = video). `autoQueue`: new episodes that
match are added to Up Next by the device that fetches them. Fields the server doesn't know are kept for newer apps.

A wrong value for one of these keys refuses the push (400). Any other key (1–64 characters: letters, digits, `.`, `_`, `-`,
starting with a letter) is stored as given, up to 4 KB of JSON, so newer apps can sync settings an older server doesn't
know. Ignore keys you don't understand.

Per-podcast settings (`subscriptions[].settings`): `speed` (0.25–5 or null), `priority`, `autoQueue` (null/true/false),
`exclude`, and since 0.10 `autoDownload` (null/true/false), `retentionMode` (null or as above), `retentionKeep` (null or 1–100),
`newTimeoutDays` (null or 0–365), and since 0.11 `youtubeChannel` (a channel id `UC…`; `""` = never look; null = the channel the feed's
`<link>` points to, if any) and `youtubeVideos` (`{episodeGuid: videoId | ""}`, at most 200; `""` = no video for that episode).
Since 0.11.1 `privateFeed`: the address of the show's paid/private feed (http(s), ≤ 2048 characters, not the public feed; null = none).
It usually carries the person's own token, so treat it like a password: clients must never log it or show it; the server never logs it
and never sends it to browsers (web API below shows `privateFeed: {host} | null` instead and leaves it out of `settings`).
Since 0.13 `trimSilence` / `voiceBoost` (null = the user's default, or true/false) and `skipIntroSec` / `skipOutroSec` (null or 0 = off,
else 1–600 s: skip the start of every episode that is started from the beginning, and count the last N seconds as finished).
Since 26.12.3 (server; apps 26.12.7) `startFrom` (ms since 1970, null = every episode: episodes released before it are left out because
the person subscribed at "the latest N" or "new episodes only"), `refreshHours` (null or 1–720: the show's own automatic refresh interval),
`autoDownloadCount` (null or 1–50: how many new episodes are downloaded at a time; null = 3) and `titleInclude` / `titleExclude` (null or
≤ 500 characters: words or phrases separated by commas; with include words a title needs one of them, an exclude word always hides; case,
accents and spacing don't matter; text without any word is stored as null). Hidden episodes are never queued or downloaded automatically,
the web API leaves them out of `/new` and marks them `filtered: true` on `/podcasts/:id`. A device's own bookkeeping (`trimmedBefore`) is
never sent and not stored.
Since 26.12.4 the server itself adds new episodes to Up Next when a feed refresh finds them (and removes unplayed automatic ones after the
new-episode timeout), so a device that hasn't been opened for a while still has a sensible queue. It is on by default; the synced setting
`serverAutoQueue` (boolean, default true) switches it off for one person, `SERVER_AUTO_QUEUE=false` for the whole server. It follows the
apps' rules (global and per-show auto-queue, front or back, title filter, `startFrom`, priority, new-episode timeout) and never queues a feed's
first fetch, episodes older than 14 days, more than 10 new at once, anything ever queued or removed before, or played; shows with a private or
bootleg feed or an `autoQueueDays` filter are left to the apps. Items it adds are normal queue items with `auto: true`. Downloads stay on the devices.
Since 26.12.4 (server; apps later) `autoQueueDays`: null or a list of 1–6 weekday numbers (1 = Monday ... 7 = Sunday, judged in the device's own
time zone): only episodes released on those days are queued automatically (e.g. a daily show where only Tuesday, Friday and Sunday matter).
Null, or all seven days, means every day. The list is stored sorted without duplicates; anything else is dropped. Old apps ignore it and never remove it.
null = follow the user's setting. Invalid values are dropped. Settings merge per key, so an older app that doesn't know a key never removes it.

### `GET /events` (server-sent events)
`hello {rev,deviceId}` on connect · `change {rev,deviceId}` something was stored (pull, unless it was you) · `progress {deviceId,deviceName,episodeId,feedUrl,guid,enclosureUrl,title,positionMs,durationMs,playing,at}`
someone is listening · `feed {feedId}` new episodes · `devices {}`. A comment every 20 s keeps it open. Offer to continue; never start playback by yourself.

## Client guidance
Push while playing every 15–30 s, and on pause, seek, stop and episode change. Push first, then pull. Don't re-save an unchanged position: it would look newer than
progress made elsewhere. Back off exponentially on errors; keep changes until a 2xx.

## Web client API (same authentication)
`GET /library`, `/podcasts/:id`, `/episodes/:id`, `/episodes/:id/chapters`, `/new?days=14`, `/queue`, `/latest`, `/search?q=` · `PUT /queue {base:[id],items:[id],auto:[id]}` ·
`GET /library/search?q=` (26.12.1+) → `{hits:[{kind:"title"|"show"|"notes"|"transcript", snippet, atMs, episode}]}` search across the user's
shows: episode titles, show names (newest 5 episodes per show), the visible text of show notes (not their HTML) and transcripts the server has
already fetched; case and accents ignored, at least 2 characters, at most 3 lines per transcript and 100 hits; `atMs` = start of a timed
transcript line. Same rules as the apps (`src/librarysearch.ts`) ·
`GET /shuffle?exclude=<episodeId>` (0.10+) → `{episode}` a weighted random episode of a subscribed podcast ·
`GET /history?limit=50` (0.10+) → `{episodes}` most recently played first, queued ones left out ·
`GET /episodes/:id/transcript` (0.11+) → `{timed, lines:[{startMs,endMs,speaker,text}], source:"vtt"|"srt"|"json"|"html"|"text", language}` from the feed's `podcast:transcript` (best link: VTT, SRT, JSON, HTML, text; fetched once, then cached); `404 no_transcript` when the episode has none or it can't be read. Episodes carry `hasTranscript` · Since 26.12.4 an episode without a publisher transcript may answer with `source:"auto"`: one made by the person's own agent over MCP (docs/MCP.md); likewise `/episodes/:id/chapters` answers `source:"auto"` with chapters marked `auto:true` (and `ad:true` for advertisements) when the publisher has none, and `/episodes/:id` reports `hasTranscript:true`. Clients that ignore the extra fields are unaffected.
`podcast:person` (0.11+): `GET /podcasts/:id` and `GET /episodes/:id` carry `persons:[{name,role,group,img,href,imgUrl}]` (role/group lower case, default `host`/`cast`; `img` through the art proxy, `imgUrl` (0.11.4+) the feed's own picture address; an episode without its own people gets the show's) ·
People (0.11.4+, derived from the feeds of the user's own library; nothing stored or synced, no outside lookup):
`GET /people` → `{people:[{name,role,img,imgUrl,href,shows}]}` one entry per person (same page, else same name + picture; name-only entries kept apart), most shows first ·
`GET /people/shows?name=&role=&href=&img=<imgUrl>&from=<podcastId>` → `{shows:[{podcastId,title,image,match:"same"|"maybe",roles:["Host"],episodeCount,summary}]}`
(`400` without a name). Matching (`src/people.ts`, same rules in the apps): the same `href` (scheme, `www.`, trailing slash, fragment and host case ignored) = same
person; same name (case/spacing ignored) and the same picture, unless they have two different pages = same; same name otherwise = `maybe` ("may be the same
person", never merged silently). `from` = the show the person was opened from (counts as `same`). Order: same, then shows they host, then title ·
`podcast:funding` (0.11+): `GET /podcasts/:id` carries `funding:[{url,text}]` (http(s) only, text defaults to "Support the show", at most 5) ·
`podcast:guid` (0.11+): `GET /podcasts/:id` carries `guid` (lower case, or null). A podcast with no rating of its own shows the newest rating of a feed with the same guid (it moved to a new address); sync records stay keyed by feed URL ·
`podcast:alternateEnclosure` (0.11+): `GET /episodes/:id` carries `alternates:[{type,url,bitrate,height,length,title,isDefault}]` (first http(s) source each, at most 10) and `video` (the version to offer: tallest up to 1080 lines, or null) ·
Watch on YouTube (0.11+): `GET /episodes/:id/youtube` → `{youtube:{videoId,url,source:"manual"|"feed"|"channel"}|null, channel:{id,source:"setting"|"feed"}|null, manual, checked}`.
Order: the person's own link (`youtubeVideos[guid]` below; `""` = never show one), the publisher's (a YouTube `podcast:alternateEnclosure` source or item
`<link>`), then a match in the show's channel RSS (the latest 15 videos; title words Jaccard ≥ 0.6, published 2 days before to 7 days after the episode,
best similarity then closest date; no API key). `checked:false` = YouTube couldn't be reached. `PUT /episodes/:id/youtube {video: URL|id|""|null}`
(null = automatic again) stores it in the show's settings, so it syncs. `GET /podcasts/:id` carries `youtubeChannel` (the channel in use, or null).
Apps match on the device with the same rules, so it works without a server ·
Private feed (0.11.1+): `PUT /subscriptions/:id/private-feed {url | null}` attaches, replaces or removes it (the server reads it
once to check it is a feed: `400 bad_url`, `422 feed_unreadable`; messages never contain the address). Clients merge the two
sources with the rules in `src/privatefeed.ts` (`mergeSources`): the private feed always wins (its audio for an episode in both),
bonus and public-only episodes stay in the one list, an episode keeps the identity (guid, under the public feed URL) it was first
stored with; twins by guid, then the same enclosure, then the same title (ad-free/premium markers ignored) within 10 days.
The server also fetches the private feed (kept in its own feed row under a hashed key, deleted when nobody has it attached) so the web
player shows the same merged list on `GET /podcasts/:id`; its episodes play and save progress under the show's public feed URL and the
apps' identity. Not merged on the web yet: Home/New, search and Up Next lists show the public episodes only ·
Bootleg feed (0.11.4+): a show's early, unedited members' recording. Per-show settings `bootlegFeed` (address, a secret like
`privateFeed`: only apps get it through sync; browsers see `bootlegFeed:{host,mode}` on `GET /library` and `GET /podcasts/:id`) and
`bootlegMode` (`"monitor"` default = listed, marked, notified, never auto-queued/downloaded by the apps; `"listen"` = normal auto rules;
null when removed). `PUT /subscriptions/:id/bootleg-feed {url | null, mode?}` attaches/replaces/removes it (read once: `400 bad_url`,
`422 feed_unreadable`, never echoing the address), `{mode}` alone changes the mode (`409 no_bootleg_feed` without one).
`GET /podcasts/:id/bootleg` → `{bootlegFeed, episodes}` the bootleg episodes with no edited version yet. Precedence per episode:
paid > public > bootleg (`src/bootleg.ts`, same rules in the apps): a bootleg episode with a twin (guid, then audio URL, then title
with "unedited"/"bootleg"/"live stream" markers ignored, within 10 days) adds nothing; one without is listed in `GET /podcasts/:id`
with `bootleg: true`, presented as the show's episode (progress under the show's feed URL and its identity); bootleg-only episodes
older than 14 days are not brought in unless the person has state for them. An episode keeps the identity it was first stored with.
Positions never carry between cuts: when the edited episode replaces a bootleg the person had started, the apps reset the position to 0
(a normal, newer progress change) and show a note; a finished one stays played. The server refreshes the bootleg feed in its own
feed row (hashed key, deleted when nobody has it attached, and with the account) ·
`podcast:season`/`podcast:episode` (0.11+): episodes carry `numbering` ("Season 2 · Episode 5", using the tags' `name`/`display`; null without those tags); `GET /podcasts/:id` carries `medium` (lower case or null) and `locked` (boolean) ·
Playlists (0.13+): `GET /playlists` → `{playlists:[{id,name,sort,autoQueue,rules}]}` (the user's `playlist.<id>` settings), `GET /playlists/:id` → `{playlist, episodes:[…]}` (the apps' rules and order over the subscribed shows; "downloaded only" isn't applied: browsers have no downloads) · `GET /settings` → `{settings:[{key,value,changedAt,rev,updatedAt,deviceId}]}`, `PUT /settings {values:{key:value}}` (0.10+) ·
`POST /episodes/played {ids,played}`, `/episodes/:id/progress {positionMs,durationMs,playing,finished,changedAt,clientTime}`, `/subscriptions {url}`, `/refresh {podcastId?}` ·
`PATCH/DELETE /subscriptions/:id` · `GET /export/opml|history`, `POST /import/opml|history` (the app's formats, see `HISTORY_FORMAT.md`) ·
`GET /art/:signature/:url`, `/chapter-art/:file`, `/audio/:episodeId` (range proxy). Chapters come from Podcasting 2.0 JSON, else PSC, else the MP3's ID3 tag read with HTTP Range.
