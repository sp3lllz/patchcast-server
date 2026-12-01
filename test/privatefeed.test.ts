import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeSources, titleKey, type KnownEp } from "../src/privatefeed.ts";

// v0.11.1 F3: the private feed always wins. Same cases in PatchcastCore PrivateFeedTests and Android PrivateFeedTest.
interface E { guid: string; title: string; pubDate: number | null; audioUrl: string }
const D = Date.parse("2026-11-20T08:00:00Z"), DAY = 86_400_000;
const audio = (b: E, f: E): E => ({ ...b, audioUrl: f.audioUrl });
const ep = (guid: string, title: string, pubDate: number | null, audioUrl: string): E => ({ guid, title, pubDate, audioUrl });
const known = (m: { guid: string; ep: E; fromPrivate: boolean }[]): KnownEp[] => m.map((x) => ({ ...x.ep, fromPrivate: x.fromPrivate }));
const view = (m: { guid: string; ep: E; fromPrivate: boolean }[]) => m.map((x) => [x.guid, x.ep.title, x.ep.audioUrl, x.fromPrivate]).sort();

test("titles compare without ad-free / premium markers, punctuation, case or accents", () => {
  assert.equal(titleKey("Episode 12: Café (Ad-Free)"), titleKey("episode 12 – cafe"));
  assert.equal(titleKey("[Premium] The Big One"), titleKey("The Big One"));
  assert.equal(titleKey("The Big One - Early Access"), titleKey("The Big One"));
  assert.notEqual(titleKey("Bonus: The Big One"), titleKey("The Big One"), "a bonus episode is a different episode");
});

test("first merge: twins get the private audio under the public identity; bonus and public-only episodes stay", () => {
  const pub = [ep("p1", "Foo", D, "https://pub/1.mp3"), ep("p2", "Bar", D - 7 * DAY, "https://pub/2.mp3")];
  const priv = [ep("x1", "Foo (Ad-Free)", D - DAY, "https://priv/1.mp3"), ep("x3", "Bonus: Baz", D - 3 * DAY, "https://priv/3.mp3")];
  assert.deepEqual(view(mergeSources([], pub, priv, audio)), [
    ["p1", "Foo", "https://priv/1.mp3", true],
    ["p2", "Bar", "https://pub/2.mp3", false],
    ["x3", "Bonus: Baz", "https://priv/3.mp3", true],
  ]);
});

test("the same guid in both feeds is one episode", () => {
  const r = mergeSources([], [ep("g", "Foo", D, "https://pub/1.mp3")], [ep("g", "Foo", D, "https://priv/1.mp3")], audio);
  assert.deepEqual(view(r), [["g", "Foo", "https://priv/1.mp3", true]]);
});

test("early access: the private copy came first, so the public copy joins its row (no duplicate, same identity)", () => {
  const first = mergeSources([], [], [ep("x9", "New one", D, "https://priv/9.mp3")], audio);
  assert.deepEqual(view(first), [["x9", "New one", "https://priv/9.mp3", true]]);
  const later = mergeSources(known(first), [ep("g9", "New one", D + 5 * DAY, "https://pub/9.mp3")], [ep("x9", "New one", D, "https://priv/9.mp3")], audio);
  assert.deepEqual(view(later), [["x9", "New one", "https://priv/9.mp3", true]]);
});

test("private feed unreachable: nothing taken from it is undone; new public episodes still arrive", () => {
  const stored = mergeSources([], [ep("p1", "Foo", D, "https://pub/1.mp3")], [ep("x1", "Foo", D, "https://priv/1.mp3")], audio);
  const r = mergeSources(known(stored), [ep("p1", "Foo", D, "https://pub/1.mp3"), ep("p2", "Newer", D + DAY, "https://pub/2.mp3")], null, audio);
  assert.deepEqual(view(r), [["p2", "Newer", "https://pub/2.mp3", false]]);
});

test("private feed removed: its twins go back to the public audio under the same identity", () => {
  const stored = mergeSources([], [ep("p1", "Foo", D, "https://pub/1.mp3")], [ep("x1", "Foo", D, "https://priv/1.mp3")], audio);
  assert.deepEqual(view(mergeSources(known(stored), [ep("p1", "Foo", D, "https://pub/1.mp3")], [], audio)), [["p1", "Foo", "https://pub/1.mp3", false]]);
});

test("ambiguous or too far apart: not merged, both stay visible", () => {
  const pub = [ep("a", "Q&A", D - 3 * DAY, "https://pub/a.mp3"), ep("b", "Q&A", D + 3 * DAY, "https://pub/b.mp3"), ep("c", "Mailbag", D - 20 * DAY, "https://pub/c.mp3")];
  const priv = [ep("x", "Q&A", D, "https://priv/x.mp3"), ep("y", "Mailbag", D, "https://priv/y.mp3")];
  assert.deepEqual(view(mergeSources([], pub, priv, audio)).map((v) => v[0]), ["a", "b", "c", "x", "y"]);
});

test("refreshing again changes nothing (stable identities)", () => {
  const pub = [ep("p1", "Foo", D, "https://pub/1.mp3"), ep("p2", "Bar", D - 7 * DAY, "https://pub/2.mp3")];
  const priv = [ep("x1", "Foo", D, "https://priv/1.mp3"), ep("x3", "Bonus", D, "https://priv/3.mp3")];
  const a = mergeSources([], pub, priv, audio);
  assert.deepEqual(view(mergeSources(known(a), pub, priv, audio)), view(a));
});

import { PassThrough } from "node:stream";
import { Browser, Device, serve, withAdmin, addUser } from "./helpers.ts";

test("API: attach a private feed; browsers never see its address; apps get it through sync; remove; gone with the account", async () => {
  const TOKEN = "s3cr3t-T0KEN-abc";
  const PUB = `<rss><channel><title>Show</title><item><guid>p1</guid><title>Foo</title><enclosure url="https://example.com/1.mp3"/></item></channel></rss>`;
  let privBody = "";
  const PRIV = `<rss><channel><title>Show (Premium)</title><item><guid>x1</guid><title>Foo (Ad-Free)</title><enclosure url="https://example.com/x1.mp3"/></item></channel></rss>`;
  privBody = PRIV;
  const host = await serve((req, res) => {
    if (req.url === "/pub") { res.setHeader("content-type", "application/rss+xml"); return res.end(PUB); }
    if (req.url === `/priv/${TOKEN}.rss`) { res.setHeader("content-type", "application/rss+xml"); return res.end(privBody); }
    if (req.url === "/notafeed") return res.end("<html>hello</html>");
    res.statusCode = 401; res.end();
  });
  const logs = new PassThrough(); let logText = ""; logs.on("data", (c) => (logText += c));
  const ctx = await withAdmin({ SSRF_ALLOW_HOSTS: host.host, LOG_LEVEL: "info" }, { logStream: logs });
  try {
    addUser(ctx, "sam");
    const b = new Browser(ctx); await b.login("sam");
    const sub = (await b.req("POST", "/api/v1/subscriptions", { url: `${host.url}/pub` })).json;
    const secret = `${host.url}/priv/${TOKEN}.rss`;
    // Bad input and unreadable feeds are refused without echoing the address.
    assert.equal((await b.req("PUT", `/api/v1/subscriptions/${sub.id}/private-feed`, { url: "ftp://x" })).status, 400);
    assert.equal((await b.req("PUT", `/api/v1/subscriptions/${sub.id}/private-feed`, { url: `${host.url}/pub` })).status, 400, "the public feed itself");
    const wrong = await b.req("PUT", `/api/v1/subscriptions/${sub.id}/private-feed`, { url: `${host.url}/priv/WRONG-${TOKEN}.rss` });
    assert.equal(wrong.status, 422); assert.ok(!wrong.body.includes(TOKEN), "error doesn't echo the address");
    assert.equal((await b.req("PUT", `/api/v1/subscriptions/${sub.id}/private-feed`, { url: `${host.url}/notafeed` })).status, 422);
    // Attach.
    const ok = await b.req("PUT", `/api/v1/subscriptions/${sub.id}/private-feed`, { url: secret });
    assert.equal(ok.status, 200); assert.deepEqual(ok.json.privateFeed, { host: host.host });
    for (const path of [`/api/v1/podcasts/${sub.id}`, "/api/v1/library"]) {
      const r = await b.req("GET", path);
      assert.ok(!r.body.includes(TOKEN), `${path} must not carry the address`);
    }
    assert.deepEqual((await b.req("GET", `/api/v1/podcasts/${sub.id}`)).json.privateFeed, { host: host.host });
    const patched = await b.req("PATCH", `/api/v1/subscriptions/${sub.id}`, { speed: 1.5 });
    assert.ok(!patched.body.includes(TOKEN), "PATCH answer neither");
    // The person's apps get it through sync, and an app can set it too.
    const phone = await new Device(ctx).login("Phone", "sam");
    assert.equal((await phone.pull()).json.subscriptions[0].settings.privateFeed, secret);
    await new Promise((r) => setTimeout(r, 3));
    await phone.push({ subscriptions: [{ feedUrl: `${host.url}/pub`, settings: { privateFeed: "javascript:alert(1)" }, settingsChangedAt: Date.now() }] });
    assert.equal((await phone.pull()).json.subscriptions[0].settings.privateFeed, secret, "invalid values are dropped");
    // The web player sees one list: the shared episode plays the private audio under its public identity, the bonus is there.
    const PRIV2 = `<rss><channel><title>Show (Premium)</title>
      <item><guid>x1</guid><title>Foo (Ad-Free)</title><enclosure url="https://example.com/x1.mp3"/></item>
      <item><guid>xb</guid><title>Bonus: Extra</title><enclosure url="https://example.com/xb-${TOKEN}.mp3"/></item></channel></rss>`;
    privBody = PRIV2;
    await b.req("POST", "/api/v1/refresh", { podcastId: sub.id });
    const list = (await b.req("GET", `/api/v1/podcasts/${sub.id}`)).json.episodes;
    assert.deepEqual(list.map((e: any) => [e.guid, e.title, e.audioUrl.replace(TOKEN, "T")]).sort(),
      [["p1", "Foo", "https://example.com/x1.mp3"], ["xb", "Bonus: Extra", "https://example.com/xb-T.mp3"]]);
    const bonus = list.find((e: any) => e.guid === "xb"), foo = list.find((e: any) => e.guid === "p1");
    assert.equal(bonus.feedId, sub.id, "presented as the show's episode");
    // Progress on both is stored under the show's public feed and the apps' identities; no private address in it.
    await b.req("POST", `/api/v1/episodes/${bonus.id}/progress`, { positionMs: 5000, durationMs: 60000, playing: false, changedAt: Date.now() });
    await b.req("POST", `/api/v1/episodes/${foo.id}/progress`, { positionMs: 7000, durationMs: 60000, playing: false, changedAt: Date.now() });
    const states = (await phone.pull()).json.episodes;
    assert.deepEqual(states.map((s: any) => [s.feedUrl, s.guid, s.positionMs]).sort(), [[`${host.url.replace("http:", "https:")}/pub`, "p1", 7000], [`${host.url.replace("http:", "https:")}/pub`, "xb", 5000]].sort());
    assert.equal(states.find((s: any) => s.guid === "p1").enclosureUrl, "https://example.com/1.mp3", "the shared episode's identity keeps the public enclosure");
    assert.equal((await b.req("GET", `/api/v1/episodes/${bonus.id}`)).json.positionMs, 5000);
    // Another person can't reach the private episodes.
    addUser(ctx, "eve"); const eve = new Browser(ctx); await eve.login("eve");
    assert.equal((await eve.req("GET", `/api/v1/episodes/${bonus.id}`)).status, 404);
    // An app on 0.11.0 pushing the show's other settings doesn't remove it.
    await new Promise((r) => setTimeout(r, 3));
    await phone.push({ subscriptions: [{ feedUrl: `${host.url}/pub`, settings: { speed: 2 }, settingsChangedAt: Date.now() }] });
    assert.equal((await phone.pull()).json.subscriptions[0].settings.privateFeed, secret);
    // Remove.
    await new Promise((r) => setTimeout(r, 3));
    assert.deepEqual((await b.req("PUT", `/api/v1/subscriptions/${sub.id}/private-feed`, { url: null })).json, { privateFeed: null });
    assert.equal((await phone.pull()).json.subscriptions[0].settings.privateFeed, null);
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM feeds WHERE key LIKE 'private:%'")!.n, 0, "its feed row and episodes are gone");
    assert.deepEqual((await b.req("GET", `/api/v1/podcasts/${sub.id}`)).json.episodes.map((e: any) => [e.guid, e.audioUrl]), [["p1", "https://example.com/1.mp3"]]);
    // Attach again, then delete the account: nothing of it is left.
    await new Promise((r) => setTimeout(r, 3));
    await b.req("PUT", `/api/v1/subscriptions/${sub.id}/private-feed`, { url: secret });
    assert.equal((await phone.req("DELETE", "/api/v1/me", { confirm: "sam" })).status, 200);
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM subscriptions WHERE settings LIKE ?", `%${TOKEN}%`)!.n, 0);
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM feeds WHERE url LIKE ?", `%${TOKEN}%`)!.n, 0, "no private feed row left");
    assert.ok(!logText.includes(TOKEN), "the address never reaches the log");
  } finally { await ctx.stop(); await host.close(); }
});
