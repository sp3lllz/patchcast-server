import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { addUser, Device, rss, serve, withAdmin, type Ctx } from "./helpers.ts";

const DAY = 86_400_000;
type Item = { guid: string; title?: string; date?: string };
const when = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toUTCString();

let host: Awaited<ReturnType<typeof serve>>;
let items: Item[] = [];
let body = () => rss(items);
before(async () => { host = await serve((_req, res) => { res.setHeader("content-type", "application/rss+xml"); res.end(body()); }); });
after(async () => { await host.close(); });

/** A server with one signed-in person following the test feed (its back catalogue stored, nothing queued). */
async function setup(env: Record<string, string> = {}, clock = () => Date.now()) {
  items = [{ guid: "old1", title: "Old one", date: when(20) }];
  body = () => rss(items);
  const ctx = await withAdmin({ SSRF_ALLOW_HOSTS: host.host, ...env }, { now: clock });
  const a = await new Device(ctx).login("phone");
  const s = await a.req("POST", "/api/v1/subscriptions", { url: `${host.url}/feed` });
  assert.equal(s.status, 200, JSON.stringify(s.json));
  const feedId = s.json.id as number;
  const key = ctx.db.get("SELECT key FROM feeds WHERE id=?", feedId)!.key as string;
  const refresh = async (...add: Item[]) => { items = [...add, ...items]; assert.equal(await ctx.feeds.refreshFeed(feedId, true), null); };
  const queue = () => ctx.db.all("SELECT guid, auto, ord FROM queue_items WHERE user_id=1 AND deleted=0 ORDER BY ord").map((r) => ({ guid: r.guid as string, auto: !!r.auto }));
  const guids = () => queue().map((q) => q.guid);
  const setting = (values: Record<string, unknown>) => a.req("PUT", "/api/v1/settings", { values });
  const show = (settings: Record<string, unknown>) => a.push({ subscriptions: [{ feedUrl: `${host.url}/feed`, settings, settingsChangedAt: Date.now() + 1000 }] });
  return { ctx, a, feedId, key, refresh, queue, guids, setting, show };
}

describe("the server adds new episodes to Up Next (26.12.4)", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => { t = await setup(); });
  const stop = async () => t.ctx.stop();

  test("a new episode found by a refresh is queued as automatic, at the back; the back catalogue is not", async () => {
    assert.deepEqual(t.guids(), [], "the first fetch queues nothing");
    await t.a.push({ queue: { base: [], items: [{ feedUrl: `${host.url}/feed`, guid: "mine" }] } });
    await t.refresh({ guid: "new1", title: "Fresh", date: when(0) });
    assert.deepEqual(t.queue(), [{ guid: "mine", auto: false }, { guid: "new1", auto: true }]);
    const pulled = (await t.a.pull()).json.queue;
    assert.deepEqual(pulled.map((q: any) => q.guid), ["mine", "new1"], "a device pulls it like any other queue change");
    await stop();
  });

  test("the front of the queue when the person chose that; newest first among the automatic ones, manual ones stay in order", async () => {
    await t.setting({ autoQueuePosition: "FRONT" });
    await t.a.push({ queue: { base: [], items: [{ feedUrl: `${host.url}/feed`, guid: "m1" }, { feedUrl: `${host.url}/feed`, guid: "m2" }] } });
    await t.refresh({ guid: "a-older", date: when(2) }, { guid: "a-newer", date: when(1) });
    assert.deepEqual(t.guids(), ["a-newer", "a-older", "m1", "m2"]);
    await stop();
  });

  test("a show's priority puts its episodes first within the automatic block", async () => {
    const other = await t.a.req("POST", "/api/v1/subscriptions", { url: `${host.url}/second` });
    assert.equal(other.status, 200);
    await t.show({ priority: 5 });
    await t.a.push({ queue: { base: [], items: [] } });
    await t.ctx.sync.changeQueue(1, () => [{ feed_key: "second.example/x", guid: "x", feed_url: "https://second.example/x", auto: 1, added_at: Date.now(), enclosure_url: null, title: "X" }]);
    await t.refresh({ guid: "p1", date: when(0) });
    assert.deepEqual(t.guids(), ["p1", "x"], "priority 5 beats the unranked show");
    await stop();
  });

  test("off for the person (synced setting), off for the operator, and the global and per-show switches", async () => {
    await t.setting({ serverAutoQueue: false });
    await t.refresh({ guid: "n1", date: when(0) });
    assert.deepEqual(t.guids(), [], "the person switched it off");
    await t.setting({ serverAutoQueue: null });
    await t.setting({ autoQueueEnabled: false });
    await t.refresh({ guid: "n2", date: when(0) });
    assert.deepEqual(t.guids(), [], "auto-queue is off for everything");
    await t.show({ autoQueue: true });
    await t.refresh({ guid: "n3", date: when(0) });
    assert.deepEqual(t.guids(), ["n3"], "a show can switch it on again");
    await t.setting({ autoQueueEnabled: null });
    await t.show({ autoQueue: false });
    await t.refresh({ guid: "n4", date: when(0) });
    assert.deepEqual(t.guids(), ["n3"], "or off for itself");
    await stop();
    const off = await setup({ SERVER_AUTO_QUEUE: "false" });
    await off.refresh({ guid: "z", date: when(0) });
    assert.deepEqual(off.guids(), [], "SERVER_AUTO_QUEUE=false");
    await off.ctx.stop();
  });

  test("the show's rules are respected: title filter, start point, weekday filter, private and bootleg feeds", async () => {
    await t.show({ titleExclude: "rerun", titleInclude: null });
    await t.refresh({ guid: "r", title: "A rerun of episode 4", date: when(0) }, { guid: "ok", title: "Episode 5", date: when(0) });
    assert.deepEqual(t.guids(), ["ok"]);
    await t.show({ titleExclude: null, startFrom: Date.now() + 2 * 3600_000 });
    await t.refresh({ guid: "early", date: when(0) });
    assert.deepEqual(t.guids(), ["ok"], "released before the show's start point");
    await t.show({ startFrom: null, autoQueueDays: [2, 5] });
    await t.refresh({ guid: "days", date: when(0) });
    assert.deepEqual(t.guids(), ["ok"], "weekday-filtered shows are left to the apps (the server doesn't know the time zone)");
    await t.show({ autoQueueDays: null, bootlegFeed: "https://example.com/members/secret-token" });
    await t.refresh({ guid: "boot", date: when(0) });
    assert.deepEqual(t.guids(), ["ok"], "a show with a bootleg feed is left to the apps");
    await stop();
  });

  test("nothing old, nothing from the future, no floods, nothing already known", async () => {
    await t.refresh({ guid: "ancient", date: when(30) });
    assert.deepEqual(t.guids(), [], "older than two weeks");
    await t.refresh({ guid: "future", date: new Date(Date.now() + 3 * DAY).toUTCString() });
    assert.deepEqual(t.guids(), [], "more than a day ahead");
    await t.refresh(...Array.from({ length: 11 }, (_, i) => ({ guid: `flood${i}`, date: when(0) })));
    assert.deepEqual(t.guids(), [], "11 at once looks like a feed that renumbered itself");
    await stop();
  });

  test("an episode that was queued and then removed never comes back; played ones and ones already queued are skipped", async () => {
    await t.refresh({ guid: "gone", date: when(0) });
    assert.deepEqual(t.guids(), ["gone"]);
    await t.a.push({ queue: { base: [{ feedUrl: `${host.url}/feed`, guid: "gone" }], items: [] } });
    assert.deepEqual(t.guids(), []);
    const id = t.ctx.db.get("SELECT id FROM episodes WHERE guid='gone'")!.id as number;
    assert.equal(t.ctx.serverQueue.onNewEpisodes(t.key, [id]), 0, "removed by the person: not again");
    await t.a.push({ episodes: [{ feedUrl: `${host.url}/feed`, guid: "heard", played: true, playedChangedAt: Date.now() }] });
    await t.refresh({ guid: "heard", date: when(0) });
    assert.deepEqual(t.guids(), [], "already played on another device");
    await t.a.push({ queue: { base: [], items: [{ feedUrl: `${host.url}/feed`, guid: "mine2" }] } });
    const mine = t.ctx.db.get("SELECT id FROM episodes WHERE guid='old1'")!.id as number;
    assert.equal(t.ctx.serverQueue.onNewEpisodes(t.key, [mine]), 0, "an old episode is not new even when asked about again");
    await stop();
  });

  test("only people who follow the show and want it: a second person, a person with it switched off", async () => {
    addUser(t.ctx, "sam");
    const b = await new Device(t.ctx).login("sam phone", "sam");
    assert.equal((await b.req("POST", "/api/v1/subscriptions", { url: `${host.url}/feed` })).status, 200);
    addUser(t.ctx, "kim");
    const c = await new Device(t.ctx).login("kim phone", "kim");
    await c.req("PUT", "/api/v1/settings", { values: { serverAutoQueue: false } });
    await c.req("POST", "/api/v1/subscriptions", { url: `${host.url}/feed` });
    addUser(t.ctx, "lee"); // follows nothing
    await t.refresh({ guid: "shared", date: when(0) });
    const rows = (u: string) => t.ctx.db.all("SELECT guid FROM queue_items q JOIN users x ON x.id=q.user_id WHERE x.username=? AND deleted=0", u).map((r) => r.guid);
    assert.deepEqual([rows("patch"), rows("sam"), rows("kim"), rows("lee")], [["shared"], ["shared"], [], []]);
    await stop();
  });

  test("a feed's very first read (nothing stored yet) is its back catalogue, not new episodes", async () => {
    const url = `${host.url}/fresh`;
    const id = Number(t.ctx.db.run("INSERT INTO feeds(key,url,title) VALUES(?,?,?)", "fresh.example/feed", url, "Fresh").lastInsertRowid);
    t.ctx.db.run("INSERT INTO subscriptions(user_id,feed_key,feed_url,title,settings,added_at,changed_at,rev,updated_at) VALUES(1,'fresh.example/feed',?, 'Fresh','{}',1,1,1,1)", url);
    items = [{ guid: "day0", date: when(0) }];
    assert.equal(await t.ctx.feeds.refreshFeed(id, true), null);
    assert.equal(t.ctx.db.get("SELECT COUNT(*) n FROM episodes WHERE feed_id=?", id)!.n, 1, "stored");
    assert.deepEqual(t.guids(), [], "but not queued");
    items = [{ guid: "day1", date: when(0) }, ...items];
    assert.equal(await t.ctx.feeds.refreshFeed(id, true), null);
    assert.deepEqual(t.guids(), ["day1"], "the next refresh's new episode is");
    await stop();
  });

  test("a refresh that fails or finds nothing new changes nothing", async () => {
    await t.refresh();
    body = () => "not xml at all";
    assert.notEqual(await t.ctx.feeds.refreshFeed(t.feedId, true), null);
    assert.deepEqual(t.guids(), []);
    await stop();
  });
});

describe("the server takes old automatic episodes out again", () => {
  let clock = Date.now();
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => { clock = Date.now(); t = await setup({}, () => clock); });

  test("unplayed, unstarted automatic ones expire after the timeout; manual, started and played ones stay", async () => {
    await t.a.push({ queue: { base: [], items: [{ feedUrl: `${host.url}/feed`, guid: "manual" }] } });
    await t.refresh({ guid: "auto-a", date: when(0) }, { guid: "auto-started", date: when(0) });
    await t.a.push({ episodes: [{ feedUrl: `${host.url}/feed`, guid: "auto-started", positionMs: 60_000, positionChangedAt: clock }] });
    assert.deepEqual(t.guids().sort(), ["auto-a", "auto-started", "manual"]);
    clock += 13 * DAY;
    assert.equal(t.ctx.serverQueue.expire(1), 0, "inside the 14 days");
    clock += 2 * DAY;
    assert.equal(t.ctx.serverQueue.expire(1), 1);
    assert.deepEqual(t.guids().sort(), ["auto-started", "manual"]);
    assert.equal((await t.a.pull()).json.queue.length, 2, "devices see it");
    await t.ctx.stop();
  });

  test("the person's own timeout, the show's own, and never", async () => {
    await t.setting({ newEpisodeTimeoutDays: 3 });
    await t.refresh({ guid: "a1", date: when(0) });
    clock += 4 * DAY;
    assert.equal(t.ctx.serverQueue.expire(1), 1, "3 days");
    await t.setting({ newEpisodeTimeoutDays: 0 });
    await t.refresh({ guid: "a2", date: new Date(clock).toUTCString() });
    clock += 60 * DAY;
    assert.equal(t.ctx.serverQueue.expire(1), 0, "never");
    await t.show({ newTimeoutDays: 7 });
    assert.equal(t.ctx.serverQueue.expire(1), 1, "the show's own 7 days beats the person's never");
    await t.ctx.stop();
  });

  test("switched off for the person: nothing is removed", async () => {
    await t.refresh({ guid: "b1", date: when(0) });
    await t.setting({ serverAutoQueue: false });
    clock += 40 * DAY;
    assert.equal(t.ctx.serverQueue.expireAll(), 0);
    assert.deepEqual(t.guids(), ["b1"]);
    await t.ctx.stop();
  });
});

test("the synced setting is a boolean; anything else is refused", async () => {
  const ctx = await withAdmin();
  const d = await new Device(ctx).login("phone");
  assert.equal((await d.req("PUT", "/api/v1/settings", { values: { serverAutoQueue: "yes" } })).status, 400);
  assert.equal((await d.req("PUT", "/api/v1/settings", { values: { serverAutoQueue: false } })).status, 200);
  await ctx.stop();
});
