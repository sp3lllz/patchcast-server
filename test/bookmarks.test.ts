import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Browser, Device, withAdmin, addUser, type Ctx } from "./helpers.ts";

const FEED = "https://example.com/feed";

describe("bookmarks (0.13.1 label, server 26.12.1)", () => {
  let ctx: Ctx, a: Device, b: Device, clock: number;
  const T0 = 1_800_000_000_000;
  beforeEach(async () => {
    clock = T0;
    ctx = await withAdmin({}, { now: () => clock });
    a = await new Device(ctx).login("Pixel"); b = await new Device(ctx).login("Mac");
  });
  afterEach(() => ctx.stop());
  const marks = async (d: Device = b, since = 0) => (await d.pull(since)).json.bookmarks as any[];
  const mk = (over: Record<string, unknown> = {}) => ({ id: "bm-1", feedUrl: FEED, guid: "ep1", positionMs: 61_000, note: "great bit", createdAt: clock, changedAt: clock, ...over });

  test("a bookmark syncs to the other device; the push counts it", async () => {
    const r = await a.push({ clientTime: clock, bookmarks: [mk()] });
    assert.equal(r.status, 200); assert.equal(r.json.bookmarks, 1);
    const got = await marks();
    assert.equal(got.length, 1);
    assert.deepEqual([got[0].id, got[0].feedUrl, got[0].guid, got[0].positionMs, got[0].note, got[0].deleted], ["bm-1", FEED, "ep1", 61_000, "great bit", false]);
    assert.ok(got[0].rev > 0);
    assert.equal((await a.push({ clientTime: clock, bookmarks: [mk()] })).json.bookmarks, 0, "the same bookmark again changes nothing");
  });

  test("newest change wins: a note edit, an older edit loses, deletion is a tombstone that an older edit can't undo", async () => {
    await a.push({ clientTime: clock, bookmarks: [mk()] });
    clock += 1000;
    await b.push({ clientTime: clock, bookmarks: [mk({ note: "edited", changedAt: clock })] });
    assert.equal((await marks(a))[0].note, "edited");
    await a.push({ clientTime: clock, bookmarks: [mk({ note: "stale", changedAt: T0 + 10 })] });
    assert.equal((await marks(a))[0].note, "edited", "older edit loses");
    clock += 1000;
    await a.push({ clientTime: clock, bookmarks: [mk({ deleted: true, changedAt: clock })] });
    let got = await marks(b);
    assert.equal(got[0].deleted, true); assert.equal(got[0].note, "", "a deleted bookmark keeps no text");
    await b.push({ clientTime: clock, bookmarks: [mk({ note: "offline edit", changedAt: T0 + 1500 })] });
    got = await marks(b);
    assert.equal(got[0].deleted, true, "older edit doesn't resurrect");
  });

  test("only changes since `since` come back; feed= pulls leave them out", async () => {
    await a.push({ clientTime: clock, bookmarks: [mk()] });
    const rev = (await b.pull()).json.rev;
    assert.deepEqual(await marks(b, rev), []);
    clock += 1000;
    await a.push({ clientTime: clock, bookmarks: [mk({ id: "bm-2", positionMs: 5000, note: "", changedAt: clock })] });
    assert.deepEqual((await marks(b, rev)).map((x) => x.id), ["bm-2"]);
    assert.deepEqual((await b.req("GET", `/api/v1/sync?since=0&feed=${encodeURIComponent(FEED)}`)).json.bookmarks, []);
  });

  test("bad bookmarks refuse the push; other users can't see them; pushes without bookmarks are fine", async () => {
    for (const bad of [{ id: "" }, { id: "has space" }, { id: "x".repeat(65) }, { positionMs: -1 }, { positionMs: "5" }, { note: "x".repeat(2001) }, { note: 5 }, { feedUrl: "nope" }, { guid: null, enclosureUrl: null }])
      assert.equal((await a.push({ bookmarks: [mk(bad)] })).status, 400, JSON.stringify(bad));
    assert.equal((await a.push({ bookmarks: "x" })).status, 400);
    assert.deepEqual(await marks(a), [], "nothing stored from refused pushes");
    await a.push({ bookmarks: [mk()] });
    addUser(ctx, "sam");
    const s = await new Device(ctx).login("Sam", "sam");
    assert.deepEqual(await marks(s), []);
    assert.equal((await b.push({ episodes: [{ feedUrl: FEED, guid: "1", positionMs: 5 }] })).status, 200);
  });

  test("an episode is matched by enclosure when its guid is unknown, like positions", async () => {
    ctx.db.run("INSERT INTO feeds(key,url,title) VALUES(?,?,?)", "example.com/feed", FEED, "X");
    const fid = (ctx.db.get("SELECT id FROM feeds WHERE key=?", "example.com/feed") as any).id;
    ctx.db.run("INSERT INTO episodes(feed_id,guid,title,audio_url,first_seen) VALUES(?,?,?,?,1)", fid, "real-guid", "E", "https://cdn.example.com/e.mp3");
    await a.push({ bookmarks: [mk({ guid: null, enclosureUrl: "https://cdn.example.com/e.mp3" })] });
    assert.equal((await marks())[0].guid, "real-guid");
  });

  test("web: add at a position with a note, list per episode and overall, edit the note, delete; the apps see it", async () => {
    const w = new Browser(ctx); await w.login();
    ctx.db.run("INSERT INTO feeds(key,url,title) VALUES(?,?,?)", "example.com/feed", FEED, "Show");
    const fid = (ctx.db.get("SELECT id FROM feeds WHERE key=?", "example.com/feed") as any).id;
    ctx.db.run("INSERT INTO episodes(feed_id,guid,title,audio_url,first_seen) VALUES(?,?,?,?,1)", fid, "ep1", "Episode one", "https://cdn.example.com/1.mp3");
    const eid = (ctx.db.get("SELECT id FROM episodes WHERE guid='ep1'") as any).id;
    await a.push({ subscriptions: [{ feedUrl: FEED, title: "Show" }] });
    const add = await w.req("POST", `/api/v1/episodes/${eid}/bookmarks`, { positionMs: 42_500, note: "from the web" });
    assert.equal(add.status, 200);
    const id = add.json.bookmark.id;
    assert.match(id, /^[A-Za-z0-9_-]{1,64}$/);
    assert.equal((await w.req("POST", `/api/v1/episodes/${eid}/bookmarks`, { positionMs: -5 })).status, 400);
    const list = (await w.req("GET", "/api/v1/bookmarks")).json.bookmarks;
    assert.equal(list.length, 1);
    assert.deepEqual([list[0].positionMs, list[0].note, list[0].episode.id, list[0].episode.title], [42_500, "from the web", eid, "Episode one"]);
    assert.equal((await w.req("GET", `/api/v1/bookmarks?episode=${eid}`)).json.bookmarks.length, 1);
    assert.equal((await w.req("GET", `/api/v1/bookmarks?episode=${eid + 99}`)).status, 404, "not an episode of this user");
    assert.equal((await marks(a))[0].note, "from the web", "an app pulls it");
    clock += 1000;
    assert.equal((await w.req("PUT", `/api/v1/bookmarks/${id}`, { note: "changed" })).json.bookmark.note, "changed");
    assert.equal((await marks(a))[0].note, "changed");
    assert.equal((await w.req("PUT", `/api/v1/bookmarks/nope`, { note: "x" })).status, 404);
    clock += 1000;
    assert.equal((await w.req("DELETE", `/api/v1/bookmarks/${id}`)).status, 200);
    assert.deepEqual((await w.req("GET", "/api/v1/bookmarks")).json.bookmarks, []);
    assert.equal((await marks(a))[0].deleted, true);
  });

  test("deleting the account removes the bookmarks", async () => {
    addUser(ctx, "sam");
    const s = await new Device(ctx).login("Sam", "sam");
    await s.push({ bookmarks: [mk()] });
    const uid = (ctx.db.get("SELECT id FROM users WHERE username='sam'") as any).id;
    assert.equal((ctx.db.get("SELECT COUNT(*) n FROM bookmarks WHERE user_id=?", uid) as any).n, 1);
    ctx.db.run("DELETE FROM users WHERE id=?", uid);
    assert.equal((ctx.db.get("SELECT COUNT(*) n FROM bookmarks WHERE user_id=?", uid) as any).n, 0);
  });
});
