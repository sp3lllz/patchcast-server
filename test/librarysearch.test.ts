import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Browser, Device, withAdmin, type Ctx } from "./helpers.ts";
import { matches, ordered, notesSnippet, snippet, term, transcriptHits } from "../src/librarysearch.ts";

// 26.12.1 (0.13.1 item 5): same cases as the apps' LibrarySearch tests.
describe("library search rules", () => {
  test("case and accents are ignored; one letter is too short", () => {
    assert.ok(matches("Café Society", "cafe")); assert.ok(matches("CAFÉ", "café")); assert.ok(!matches("Coffee", "cafe"));
    assert.equal(term("  a "), null); assert.equal(term(" Swift "), "swift");
  });
  test("snippets are centred on the match with ellipses, whitespace collapsed", () => {
    const s = snippet("word ".repeat(30) + "the needle is here " + "more ".repeat(30), "needle", 20);
    assert.ok(s.includes("needle") && s.startsWith("…") && s.endsWith("…") && s.length <= 20 * 2 + 6 + 4);
    assert.equal(snippet("Short needle text", "needle", 40), "Short needle text");
    assert.equal(snippet("a\n\n  needle\tb", "needle", 40), "a needle b");
  });
  test("show notes match their visible text, not their markup", () => {
    const html = `<p>Visit <a href="https://example.com/needle">our site</a> for <b>details</b></p>`;
    assert.equal(notesSnippet(html, "needle"), null);
    assert.equal(notesSnippet(html, "details"), "Visit our site for details");
  });
  test("order: title, show, notes, transcript; newest first", () => {
    const h = (episodeId: number, kind: any, pubDate: number) => ({ episodeId, kind, snippet: "", atMs: null, pubDate });
    assert.deepEqual(ordered([h(1, "transcript", 9), h(2, "notes", 8), h(3, "title", 1), h(4, "title", 5), h(5, "show", 7)]).map((x) => x.episodeId), [4, 3, 5, 2, 1]);
  });
  test("transcript lines with their time, at most three per episode, speakers count", () => {
    const t = { timed: true, lines: Array.from({ length: 10 }, (_, i) => ({ startMs: i * 1000, endMs: null, speaker: i === 2 ? "Casey" : null, text: i % 2 === 0 ? `the Needle line ${i}` : "other" })) };
    assert.deepEqual(transcriptHits(t, 7, null, "needle").map((x) => x.atMs), [0, 2000, 4000]);
    assert.deepEqual(transcriptHits(t, 7, null, "casey").map((x) => x.atMs), [2000]);
    assert.equal(transcriptHits({ timed: false, lines: [{ startMs: null, endMs: null, speaker: null, text: "a needle" }] }, 1, null, "needle")[0].atMs, null);
  });
});

describe("GET /api/v1/library/search", () => {
  let ctx: Ctx;
  beforeEach(async () => { ctx = await withAdmin(); });
  afterEach(() => ctx.stop());

  test("titles, notes and cached transcripts of the user's shows only", async () => {
    const w = new Browser(ctx); await w.login();
    const d = await new Device(ctx).login("Pixel");
    const add = (key: string, url: string, title: string) => { ctx.db.run("INSERT INTO feeds(key,url,title) VALUES(?,?,?)", key, url, title); return (ctx.db.get("SELECT id FROM feeds WHERE key=?", key) as any).id; };
    const mine = add("example.com/feed", "https://example.com/feed", "Mine"), other = add("example.com/other", "https://example.com/other", "Other");
    const ep = (fid: number, guid: string, title: string, description: string, transcript: string | null, pub: number) =>
      ctx.db.run("INSERT INTO episodes(feed_id,guid,title,description,audio_url,first_seen,pub_date,transcripts,transcript,transcript_source) VALUES(?,?,?,?,?,1,?,?,?,?)",
        fid, guid, title, description, `https://cdn/${guid}.mp3`, pub, transcript ? "[]" : null, transcript, transcript ? "vtt" : null);
    ep(mine, "a", "Zebra special", "", null, 3);
    ep(mine, "b", "Notes", "<p>All about <b>zebras</b> <a href='https://x/quokka'>link</a></p>", null, 2);
    ep(mine, "c", "Talk", "", JSON.stringify({ timed: true, lines: [{ startMs: 65000, endMs: null, speaker: "Guest", text: "then a zebra walked in" }], source: "vtt", language: null }), 1);
    ep(other, "z", "Zebra elsewhere", "", null, 9);
    await d.push({ subscriptions: [{ feedUrl: "https://example.com/feed", title: "Mine" }] });
    const r = await w.req("GET", "/api/v1/library/search?q=Zebra");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.hits.map((h: any) => [h.kind, h.episode.title, h.atMs]), [["title", "Zebra special", null], ["notes", "Notes", null], ["transcript", "Talk", 65000]]);
    assert.match(r.json.hits[2].snippet, /Guest: then a zebra walked in/);
    assert.deepEqual((await w.req("GET", "/api/v1/library/search?q=quokka")).json.hits, [], "links in the notes don't count");
    assert.deepEqual((await w.req("GET", "/api/v1/library/search?q=z")).json.hits, []);
    // 26.12.2: % and _ are searched as themselves (they were dropped, so "snake_case" looked for "snakecase").
    ep(mine, "d", "Code", "<p>We use snake_case and 100% effort</p>", null, 0);
    assert.deepEqual((await w.req("GET", `/api/v1/library/search?q=${encodeURIComponent("snake_case")}`)).json.hits.map((h: any) => h.episode.title), ["Code"]);
    assert.deepEqual((await w.req("GET", `/api/v1/library/search?q=${encodeURIComponent("100%")}`)).json.hits.map((h: any) => h.episode.title), ["Code"]);
    assert.deepEqual((await w.req("GET", `/api/v1/library/search?q=${encodeURIComponent("snake%case")}`)).json.hits, [], "% is not a wildcard");
  });
});
