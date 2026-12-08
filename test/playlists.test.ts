import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { selectPlaylist, playlistsFrom, type Candidate, type Playlist } from "../src/playlists.ts";
import { Browser, serve, rss, withAdmin, type Ctx } from "./helpers.ts";

const now = 1_800_000_000_000, day = 86_400_000, A = "https://example.com/a.xml", B = "https://example.com/b.xml";
const c = (id: number, o: Partial<Candidate> & { min?: number | null; ageDays?: number } = {}): Candidate => ({
  id, feedUrl: o.feedUrl ?? A, played: o.played ?? false, durationMs: o.min === null ? null : (o.min ?? 30) * 60_000,
  pubDate: now - (o.ageDays ?? 1) * day, mime: o.mime === undefined ? "audio/mpeg" : o.mime, audioUrl: o.audioUrl ?? `https://x/${id}.mp3`,
});
// Same library and expectations as the apps' PlaylistsTest / PlaylistsTests.
const lib = [c(1), c(2, { played: true }), c(3, { min: 10 }), c(4, { feedUrl: B, min: 90, ageDays: 40 }), c(5, { mime: "video/mp4", min: 20 }),
  c(6, { mime: null, audioUrl: "https://x/6.m4v?t=1", min: 5, ageDays: 3 }), c(7, { min: null })];
const pl = (rules: Playlist["rules"], sort: Playlist["sort"] = "newest"): Playlist => ({ id: "x", name: "x", sort, autoQueue: false, rules });
const ids = (p: Playlist) => selectPlaylist(p, lib.map((x) => ({ ...x })), now).map((x) => x.id);

describe("playlists (0.13.0), same rules as the apps", () => {
  test("rules", () => {
    assert.deepEqual(ids(pl({ unplayedOnly: true })), [7, 5, 3, 1, 6, 4]);
    assert.deepEqual(ids(pl({ podcasts: ["http://EXAMPLE.com/b.xml"] })), [4]);
    assert.deepEqual(ids(pl({ maxMinutes: 20 })), [5, 3, 6]);
    assert.deepEqual(ids(pl({ minMinutes: 60 })), [4]);
    assert.deepEqual(ids(pl({ maxAgeDays: 7 })), [7, 5, 3, 2, 1, 6]);
    assert.deepEqual(ids(pl({ medium: "video" })), [5, 6]);
  });
  test("order", () => {
    const r = { unplayedOnly: true, maxAgeDays: 7 };
    assert.deepEqual(ids(pl(r, "oldest")), [6, 1, 3, 5, 7]);
    assert.deepEqual(ids(pl(r, "shortest")), [6, 3, 5, 1, 7]);
    assert.deepEqual(ids(pl(r, "longest")), [1, 5, 3, 6, 7]);
  });
  test("tombstones and broken values are left out; sorted by name", () => {
    const list = playlistsFrom([{ key: "playlist.b", value: JSON.stringify({ name: "Zed" }) }, { key: "playlist.a", value: JSON.stringify({ name: "Alpha", sort: "x" }) },
      { key: "playlist.gone", value: null }, { key: "playlist.bad", value: "{" }, { key: "skipBackSec", value: "10" }]);
    assert.deepEqual(list.map((p) => [p.id, p.name, p.sort]), [["a", "Alpha", "newest"], ["b", "Zed", "newest"]]);
  });

  describe("web API", () => {
    let ctx: Ctx, b: Browser, host: Awaited<ReturnType<typeof serve>>;
    before(async () => {
      host = await serve((_req, res) => { res.setHeader("content-type", "application/rss+xml"); res.end(rss([
        { guid: "old", date: new Date(Date.now() - 60 * day).toUTCString(), extra: "<itunes:duration>600</itunes:duration>" },
        { guid: "new", date: new Date(Date.now() - day).toUTCString(), extra: "<itunes:duration>3600</itunes:duration>" }])); });
      ctx = await withAdmin({ SSRF_ALLOW_HOSTS: host.host });
      b = new Browser(ctx); await b.login();
      assert.equal((await b.req("POST", "/api/v1/subscriptions", { url: `${host.url}/feed` })).status, 200);
    });
    after(async () => { await ctx.stop(); await host.close(); });
    test("lists the user's playlists and their episodes; 404 for an unknown one", async () => {
      await b.req("PUT", "/api/v1/settings", { values: { "playlist.recent": { name: "Recent", rules: { maxAgeDays: 7 } }, "playlist.short": { name: "Short", sort: "shortest", rules: { maxMinutes: 30 } } } });
      assert.deepEqual((await b.req("GET", "/api/v1/playlists")).json.playlists.map((p: any) => p.name), ["Recent", "Short"]);
      const r = (await b.req("GET", "/api/v1/playlists/recent")).json;
      assert.deepEqual(r.episodes.map((e: any) => e.guid), ["new"]);
      assert.deepEqual((await b.req("GET", "/api/v1/playlists/short")).json.episodes.map((e: any) => e.guid), ["old"]);
      assert.equal((await b.req("GET", "/api/v1/playlists/nope")).status, 404);
      await b.req("PUT", "/api/v1/settings", { values: { "playlist.recent": null } });
      assert.deepEqual((await b.req("GET", "/api/v1/playlists")).json.playlists.map((p: any) => p.name), ["Short"]);
    });
  });
});

import { introPoint, outroPoint, crossed } from "../web/src/introoutro.ts";
describe("web player skip intro / outro (0.13.0), same cases as the apps", () => {
  const hour = 3_600_000;
  test("intro", () => {
    assert.equal(introPoint(45, hour, []), 45_000);
    assert.equal(introPoint(null, hour, []), null);
    assert.equal(introPoint(30, 60_000, []), null);
    assert.equal(introPoint(45, hour, [{ startMs: 0 }, { startMs: 52_000 }]), 52_000);
    assert.equal(introPoint(45, hour, [{ startMs: 50_000, hidden: true }]), 45_000);
  });
  test("outro", () => {
    const at = outroPoint(30, hour, []);
    assert.equal(at, hour - 30_000);
    assert.ok(crossed(hour - 31_000, hour - 30_000, at));
    assert.ok(!crossed(hour - 120_000, hour - 20_000, at));
    assert.ok(!crossed(null, hour - 20_000, at));
    assert.equal(outroPoint(30, 0, []), null);
    assert.equal(outroPoint(30, hour, [{ startMs: hour - 40_000 }]), hour - 40_000);
  });
});
