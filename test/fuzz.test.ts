import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Browser, Device, withAdmin } from "./helpers.ts";
import { parseFeed, decodeXml, FeedParseError, resolveUrls, stripTags, parseJsonChapters } from "../src/feed.ts";
import { parseTranscript, transcriptKind } from "../src/transcript.ts";
import { parseOpml } from "../src/opml.ts";
import { parseTag } from "../src/id3.ts";

/** Bug hunt 26.12.3: damaged or hostile input. Fixed seed, so a failure repeats. */
let s = 12345;
const rnd = (n: number) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return Math.floor((s / 2 ** 32) * n); };
const ABSURD = ["1e300", "-1e300", "99999999999999999999999", "-9223372036854775808", "0", "", "\u0000", "٣"];
function damage(d: Buffer): Buffer {
  let b = d;
  for (let k = rnd(6) + 1; k > 0 && b.length; k--) {
    const i = rnd(b.length);
    switch (rnd(5)) {
      case 0: b = Buffer.from(b); b[i] = rnd(256); break;
      case 1: b = Buffer.concat([b.subarray(0, i), b.subarray(i + rnd(200) + 1)]); break;
      case 2: b = b.subarray(0, i); break;
      case 3: b = Buffer.concat([b.subarray(0, i), b.subarray(i, i + 60), b.subarray(i)]); break;
      default: { const t = b.toString("latin1"), m = /\d+/.exec(t.slice(i)); if (m) b = Buffer.concat([b.subarray(0, i + m.index), Buffer.from(ABSURD[rnd(ABSURD.length)]), b.subarray(i + m.index + m[0].length)]); }
    }
  }
  return b;
}
const RICH = Buffer.from(`<?xml version="1.0"?><rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:psc="http://podlove.org/simple-chapters"><channel><title>T</title><podcast:funding url="https://x.example.com">Give</podcast:funding><podcast:person role="host">A B</podcast:person><item><title>E1</title><guid>g1</guid><pubDate>Sat, 05 Dec 2026 10:00:00 +0130</pubDate><enclosure url="https://x.example.com/1.mp3" type="audio/mpeg" length="12345"/><itunes:duration>01:02:03</itunes:duration><itunes:episode>12</itunes:episode><podcast:season name="S">3</podcast:season><podcast:episode>12.5</podcast:episode><podcast:transcript url="https://x.example.com/1.vtt" type="text/vtt"/><podcast:alternateEnclosure type="video/mp4" length="100" bitrate="128000.5" height="720"><podcast:source uri="https://x.example.com/1.mp4"/></podcast:alternateEnclosure><psc:chapters><psc:chapter start="00:00:01.500" title="A"/></psc:chapters><description><![CDATA[<p>Hi &#99999999;</p>]]></description></item></channel></rss>`);

describe("damaged input", () => {
  test("feeds, OPML, chapters, transcripts and ID3 tags never fail in an unexpected way", () => {
    const fx = new URL("./fixtures/", import.meta.url);
    const feeds = readdirSync(fx).filter((f) => /\.(xml|rss)$/.test(f)).map((f) => readFileSync(new URL(f, fx)).subarray(0, 60_000));
    for (const f of [...feeds, RICH, RICH, RICH]) for (let i = 0; i < 250; i++) {
      try {
        const p = resolveUrls(parseFeed(decodeXml(damage(f))), "https://x.example.com/rss");
        for (const e of p.episodes) { stripTags((e as any).description ?? ""); for (const k of ["pubDate", "durationMs", "size"]) { const v = (e as any)[k]; assert.ok(v == null || Number.isSafeInteger(v), `${k}=${v}`); } }
      } catch (e) { if (!(e instanceof FeedParseError)) throw e; }
    }
    const ch = Buffer.from('{"version":"1.2.0","chapters":[{"startTime":0,"title":"A"},{"startTime":61.5,"endTime":99,"title":"B","toc":false}]}');
    for (let i = 0; i < 600; i++) { const t = damage(ch).toString(); let ok = true; try { JSON.parse(t); } catch { ok = false; } if (ok) for (const c of parseJsonChapters(t)) assert.ok(Number.isSafeInteger(c.startMs)); }
    const vtt = Buffer.from("WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Anna>Hello\n\n01:00:05.500 --> 01:00:07.000\nBob: Hi\n");
    for (let i = 0; i < 600; i++) for (const t of ["text/vtt", "application/srt", "application/json", "text/html"]) parseTranscript(damage(vtt).toString(), transcriptKind(t));
    assert.deepEqual(parseTranscript('{"segments":[{"startTime":1e300,"body":"bad"},{"startTime":1,"endTime":1e300,"body":"ok"}]}', "json").lines.map((l) => [l.text, l.startMs, l.endMs]), [["ok", 1000, null]]);
    const opml = Buffer.from('<opml version="2.0"><body><outline text="A"><outline type="rss" text="B" xmlUrl="https://b.example.com/rss"/></outline></body></opml>');
    for (let i = 0; i < 600; i++) parseOpml(damage(opml).toString());
    const id3 = Buffer.concat([Buffer.from("ID3\x03\0\0\0\0\x01\x00", "latin1"), Buffer.from("CHAP\0\0\0\x30\0\0ch0\0\0\0\0\x01\0\0\x10\0\xff\xff\xff\xff\xff\xff\xff\xffTIT2\0\0\0\x05\0\0\x00Hi!!", "latin1"), Buffer.alloc(90)]);
    for (let i = 0; i < 3000; i++) parseTag(Buffer.concat([id3.subarray(0, 10), damage(id3.subarray(10))]));
  });

  test("/sync: any value replaced by nonsense is refused or cleaned, never a 500, and never comes back as an unusable number", async () => {
    const clock = 1_800_000_000_000;
    const ctx = await withAdmin({}, { now: () => clock });
    try {
      const a = await new Device(ctx).login("A");
      const F = "https://x.example.com/rss";
      const good = { subscriptions: [{ feedUrl: F, title: "X", deleted: false, changedAt: clock, settings: { speed: 1.5, priority: 2, autoQueue: true, skipIntroSec: 30 }, settingsChangedAt: clock }],
        episodes: [{ feedUrl: F, guid: "g", enclosureUrl: "https://x.example.com/1.mp3", title: "E", pubDate: clock, positionMs: 5000, positionChangedAt: clock, played: false, playedChangedAt: clock, durationMs: 60_000 }],
        queue: { base: [], items: [{ feedUrl: F, guid: "g", auto: true, addedAt: clock }] },
        settings: [{ key: "skipBackSec", value: 10, changedAt: clock }, { key: "playlist.a", value: { name: "P", rules: { maxMinutes: 5 } }, changedAt: clock }],
        ratings: [{ feedUrl: F, rating: 1, changedAt: clock }], bookmarks: [{ id: "b", feedUrl: F, guid: "g", positionMs: 5, note: "n", createdAt: clock, changedAt: clock, deleted: false }], clientTime: clock };
      assert.equal((await a.req("POST", "/api/v1/sync", good)).status, 200);
      const paths: (string | number)[][] = [];
      const walk = (v: any, p: (string | number)[]) => { if (p.length) paths.push(p); if (v && typeof v === "object") for (const k of Object.keys(v)) walk(v[k], [...p, Array.isArray(v) ? Number(k) : k]); };
      walk(good, []);
      const bad: string[] = [];
      const nums = (v: any, at: string) => { if (typeof v === "number" && !Number.isSafeInteger(v) && !(Math.abs(v) < 1000)) bad.push(`pull ${at}=${v}`); else if (v && typeof v === "object") for (const k of Object.keys(v)) nums(v[k], `${at}.${k}`); };
      for (const p of paths) for (const v of [1e300, -1e300, 9007199254740993, -5, 0.5, null, true, "x", "", [], {}, "\u0000", "a".repeat(5000)]) {
        const body = structuredClone(good) as any;
        let o = body; for (const k of p.slice(0, -1)) o = o[k]; o[p.at(-1)!] = v;
        const r = await a.req("POST", "/api/v1/sync", body);
        if (r.status >= 500) bad.push(`push ${p.join(".")}=${JSON.stringify(v).slice(0, 20)} -> ${r.status}`);
        const back = await a.req("GET", "/api/v1/sync?since=0");
        if (back.status !== 200) bad.push(`pull after ${p.join(".")}=${JSON.stringify(v).slice(0, 20)} -> ${back.status}`); else nums(back.json, `after ${p.join(".")}: `);
      }
      const b = new Browser(ctx); await b.login();
      for (const u of ["/library", "/queue", "/history", "/bookmarks", "/settings", "/latest", "/library/search?q=ee"]) { const r = await b.req("GET", "/api/v1" + u); if (r.status >= 500) bad.push(`${u} -> ${r.status}`); }
      assert.deepEqual([...new Set(bad)].slice(0, 12), []);
    } finally { await ctx.stop(); }
  });
});
