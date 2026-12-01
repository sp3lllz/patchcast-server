import { test } from "node:test";
import assert from "node:assert/strict";
import { channelId, cleanYouTubeSettings, declaredVideo, matchVideo, parseYouTubeFeed, resolveYouTube, showChannel, similarity, titleWords, videoId, watchUrl } from "../src/youtube.ts";
import { pickVideo, type Alternate } from "../src/feed.ts";
import { cleanSettings } from "../src/sync.ts";
import { Browser, Device, serve, withAdmin } from "./helpers.ts";

// F1 Watch on YouTube. Same cases in Android YouTubeTest and PatchcastCore YouTubeTests.
const ID = "UCabcdefghijklmnopqrstuv";
/** Settings changes are "newest wins" by the millisecond; real people never click twice in one. */
const tick = () => new Promise((r) => setTimeout(r, 3));

test("channel ids from ids, channel URLs and the channel RSS URL; handles are not resolved", () => {
  assert.equal(channelId(ID), ID);
  assert.equal(channelId(`https://www.youtube.com/channel/${ID}`), ID);
  assert.equal(channelId(`https://youtube.com/channel/${ID}/videos`), ID);
  assert.equal(channelId(`https://www.youtube.com/feeds/videos.xml?channel_id=${ID}`), ID);
  assert.equal(channelId("https://www.youtube.com/@somebody"), null);
  assert.equal(channelId(`https://evil.example.com/channel/${ID}`), null);
  assert.equal(channelId("nonsense"), null);
});

test("channel RSS is parsed", () => {
  const xml = `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015"><entry><yt:videoId>abcdefghijk</yt:videoId><title>Ep. 12 - Tom &amp; Jerry</title>
    <published>2026-11-20T10:00:00+00:00</published></entry><entry><yt:videoId>bad</yt:videoId><title>x</title></entry></feed>`;
  assert.deepEqual(parseYouTubeFeed(xml), [{ id: "abcdefghijk", title: "Ep. 12 - Tom & Jerry", published: Date.parse("2026-11-20T10:00:00Z") }]);
  assert.equal(watchUrl("abcdefghijk"), "https://www.youtube.com/watch?v=abcdefghijk");
});

test("titles: numbering prefixes, punctuation, case and filler words don't matter", () => {
  assert.deepEqual([...titleWords("#712: The Mac Pro Is Dead (Full Episode)")], ["mac", "pro", "dead"]);
  assert.equal(similarity("712: The Mac Pro is dead", "The Mac Pro Is Dead! | ATP"), 0.75);
  assert.equal(similarity("Café talk", "cafe TALK"), 1);
});

test("matching: date window, similarity threshold, best wins, then the closest date", () => {
  const d = Date.parse("2026-11-20T08:00:00Z"), DAY = 86_400_000;
  const vids = [
    { id: "aaaaaaaaaaa", title: "Mac Pro is dead", published: d + DAY },
    { id: "bbbbbbbbbbb", title: "The Mac Pro is dead (full episode)", published: d + 3 * DAY },
    { id: "ccccccccccc", title: "Something else entirely", published: d },
    { id: "ddddddddddd", title: "Mac Pro is dead", published: d + 30 * DAY },
  ];
  assert.equal(matchVideo({ title: "712: The Mac Pro Is Dead", pubDate: d }, vids)?.id, "aaaaaaaaaaa", "same similarity: closer date");
  assert.equal(matchVideo({ title: "Completely different topic", pubDate: d }, vids), null, "below 0.6");
  assert.equal(matchVideo({ title: "Mac Pro is dead", pubDate: d + 29 * DAY }, vids)?.id, "ddddddddddd");
  assert.equal(matchVideo({ title: "Mac Pro is dead", pubDate: d - 10 * DAY }, vids), null, "outside the window");
  assert.equal(matchVideo({ title: "Mac Pro is dead", pubDate: null }, vids)?.id, "aaaaaaaaaaa", "no date: exact title only");
});

test("video ids from YouTube links; a bare id only from what a person types", () => {
  for (const u of ["https://www.youtube.com/watch?v=abcdefghijk&t=10", "https://youtu.be/abcdefghijk?si=x", "https://m.youtube.com/watch?v=abcdefghijk",
    "https://www.youtube.com/shorts/abcdefghijk", "https://www.youtube.com/live/abcdefghijk", "https://www.youtube-nocookie.com/embed/abcdefghijk",
    "https://music.youtube.com/watch?v=abcdefghijk"]) assert.equal(videoId(u), "abcdefghijk", u);
  assert.equal(videoId("abcdefghijk"), null);
  assert.equal(videoId("abcdefghijk", true), "abcdefghijk");
  assert.equal(videoId("https://evil.example.com/watch?v=abcdefghijk"), null);
  assert.equal(videoId("https://www.youtube.com/watch?v=short"), null);
  assert.equal(videoId("javascript:alert(1)//youtube.com/watch?v=abcdefghijk"), null);
  assert.equal(videoId("https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv"), null);
});

test("the publisher's declared video: alternateEnclosure source first, then the item link; not offered as a video file", () => {
  const alt = (url: string, type = "video/youtube"): Alternate => ({ type, url, bitrate: null, height: null, length: null, title: null, isDefault: false });
  assert.equal(declaredVideo({ link: "https://youtu.be/bbbbbbbbbbb", alternates: [alt("https://www.youtube.com/watch?v=aaaaaaaaaaa")] }), "aaaaaaaaaaa");
  assert.equal(declaredVideo({ link: "https://youtu.be/bbbbbbbbbbb", alternates: [] }), "bbbbbbbbbbb");
  assert.equal(declaredVideo({ link: "https://example.com/ep1", alternates: null }), null);
  assert.equal(pickVideo([alt("https://www.youtube.com/watch?v=aaaaaaaaaaa", "video/mp4")]), null, "a YouTube page is not a video file");
});

test("the show's channel: own setting, off, or the feed's YouTube link", () => {
  const feed = `https://www.youtube.com/channel/${ID}`, other = "UCzzzzzzzzzzzzzzzzzzzzzz";
  assert.deepEqual(showChannel(undefined, feed), { id: ID, source: "feed" });
  assert.deepEqual(showChannel(null, feed), { id: ID, source: "feed" });
  assert.deepEqual(showChannel(other, feed), { id: other, source: "setting" });
  assert.equal(showChannel("", feed), null);
  assert.equal(showChannel(undefined, "https://example.com"), null);
});

test("resolving: the person's choice, then the publisher's, then the channel match", () => {
  const d = Date.parse("2026-11-20T08:00:00Z");
  const videos = [{ id: "ccccccccccc", title: "Mac Pro is dead", published: d }];
  const episode = { title: "712: The Mac Pro Is Dead", pubDate: d };
  assert.deepEqual(resolveYouTube({ manual: undefined, declared: null, videos, episode }), { videoId: "ccccccccccc", url: watchUrl("ccccccccccc"), source: "channel" });
  assert.equal(resolveYouTube({ manual: undefined, declared: "bbbbbbbbbbb", videos, episode })?.source, "feed");
  assert.equal(resolveYouTube({ manual: "aaaaaaaaaaa", declared: "bbbbbbbbbbb", videos, episode })?.videoId, "aaaaaaaaaaa");
  assert.equal(resolveYouTube({ manual: "", declared: "bbbbbbbbbbb", videos, episode }), null, "never show one");
  assert.equal(resolveYouTube({ manual: undefined, declared: null, videos: null, episode }), null, "YouTube unreachable");
});

test("per-show settings keep valid YouTube values only", () => {
  const s = cleanSettings({ youtubeChannel: `https://www.youtube.com/channel/${ID}`, youtubeVideos: { g1: "https://youtu.be/aaaaaaaaaaa", g2: "", g3: "nope", g4: 5 } });
  assert.deepEqual(s, { youtubeChannel: ID, youtubeVideos: { g1: "aaaaaaaaaaa", g2: "" } });
  assert.deepEqual(cleanSettings({ youtubeChannel: "" }), { youtubeChannel: "" });
  assert.deepEqual(cleanSettings({ youtubeChannel: "https://www.youtube.com/@handle" }), {});
  const many: Record<string, string> = {};
  for (let i = 0; i < 250; i++) many["g" + i] = "aaaaaaaaaaa";
  const out: Record<string, unknown> = {};
  cleanYouTubeSettings({ youtubeVideos: many }, out);
  assert.equal(Object.keys(out.youtubeVideos as object).length, 200);
});

test("API: channel from the feed link, match, manual link synced to devices, never, automatic again, YouTube down", async () => {
  const d = Date.parse("2026-11-20T08:00:00Z");
  const FEED = `<rss><channel><title>T</title><link>https://www.youtube.com/channel/${ID}</link>
    <item><guid>e1</guid><title>712: The Mac Pro Is Dead</title><pubDate>${new Date(d).toUTCString()}</pubDate><enclosure url="https://example.com/1.mp3"/></item>
    <item><guid>e2</guid><title>Nothing like it</title><pubDate>${new Date(d).toUTCString()}</pubDate><enclosure url="https://example.com/2.mp3"/></item></channel></rss>`;
  const host = await serve((req, res) => { res.setHeader("content-type", "application/rss+xml"); res.end(FEED); });
  const ctx = await withAdmin({ SSRF_ALLOW_HOSTS: host.host });
  try {
    (ctx.feeds as any).youtube.set(ID, { at: Date.now(), ttl: 3_600_000, videos: [{ id: "ccccccccccc", title: "The Mac Pro is dead | ATP", published: d + 3_600_000 }] });
    const b = new Browser(ctx); await b.login();
    const sub = await b.req("POST", "/api/v1/subscriptions", { url: `${host.url}/feed` });
    const pod = (await b.req("GET", `/api/v1/podcasts/${sub.json.id}`)).json;
    assert.deepEqual(pod.youtubeChannel, { id: ID, source: "feed" });
    const e1 = pod.episodes.find((e: any) => e.title.startsWith("712")).id, e2 = pod.episodes.find((e: any) => e.title === "Nothing like it").id;
    assert.equal((await b.req("GET", `/api/v1/episodes/${e1}/youtube`)).json.youtube.videoId, "ccccccccccc");
    assert.equal((await b.req("GET", `/api/v1/episodes/${e2}/youtube`)).json.youtube, null);
    // Link a video by hand: wins, and reaches other devices as a per-show setting.
    const set = await b.req("PUT", `/api/v1/episodes/${e2}/youtube`, { video: "https://youtu.be/ddddddddddd" });
    assert.deepEqual(set.json.youtube, { videoId: "ddddddddddd", url: watchUrl("ddddddddddd"), source: "manual" });
    const phone = await new Device(ctx).login("Phone");
    const pulled = (await phone.pull()).json.subscriptions[0];
    assert.deepEqual(pulled.settings.youtubeVideos, { e2: "ddddddddddd" });
    assert.equal((await b.req("PUT", `/api/v1/episodes/${e1}/youtube`, { video: "not a link" })).status, 400);
    await tick();
    await b.req("PUT", `/api/v1/episodes/${e1}/youtube`, { video: "" });
    assert.equal((await b.req("GET", `/api/v1/episodes/${e1}/youtube`)).json.youtube, null, "never");
    await tick();
    await b.req("PUT", `/api/v1/episodes/${e1}/youtube`, { video: null });
    assert.equal((await b.req("GET", `/api/v1/episodes/${e1}/youtube`)).json.youtube.source, "channel", "automatic again");
    // An app on 0.10 pushes the show's settings without the YouTube keys: they are kept.
    await tick();
    await phone.push({ subscriptions: [{ feedUrl: `${host.url}/feed`, settings: { speed: 1.5 }, settingsChangedAt: Date.now() }] });
    assert.deepEqual((await b.req("GET", `/api/v1/podcasts/${sub.json.id}`)).json.settings.youtubeVideos, { e2: "ddddddddddd" });
    // Turning the channel off.
    await tick(); await b.req("PATCH", `/api/v1/subscriptions/${sub.json.id}`, { youtubeChannel: "" });
    assert.equal((await b.req("GET", `/api/v1/episodes/${e1}/youtube`)).json.youtube, null);
    // YouTube unreachable: no link, and the answer says it couldn't check.
    await tick();
    await b.req("PATCH", `/api/v1/subscriptions/${sub.json.id}`, { youtubeChannel: null });
    (ctx.feeds as any).youtube.set(ID, { at: Date.now(), ttl: 3_600_000, videos: null });
    const down = (await b.req("GET", `/api/v1/episodes/${e1}/youtube`)).json;
    assert.equal(down.youtube, null); assert.equal(down.checked, false);
  } finally { await ctx.stop(); await host.close(); }
});
