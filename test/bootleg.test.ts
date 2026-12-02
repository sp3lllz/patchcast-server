import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mergeSources, titleKey, type KnownEp } from "../src/privatefeed.ts";
import { adoptIdentities, bootlegMode, layerBootleg, replacedBootlegs, resetsPosition } from "../src/bootleg.ts";
import { Browser, Device, serve, withAdmin, addUser } from "./helpers.ts";

// 0.11.4: bootleg feeds (paid > public > bootleg). Same cases in PatchcastCore BootlegTests and Android BootlegTest.
// Synthetic fixtures shaped like ATP's real feeds: same guids/titles, bootleg ~11 h earlier and longer, 768 items.
interface E { guid: string; title: string; pubDate: number | null; audioUrl: string }
const HOUR = 3_600_000, DAY = 86_400_000;
const audio = (b: E, f: E): E => ({ ...b, audioUrl: f.audioUrl });
const ep = (guid: string, title: string, pubDate: number | null, audioUrl: string): E => ({ guid, title, pubDate, audioUrl });
const bootKnown = (l: E[]): KnownEp[] => l.map((x) => ({ ...x, fromPrivate: false, fromBootleg: true }));

test("layering: an edited twin hides the bootleg; bootleg-only and recent becomes a row; too old is not brought in unless stored", () => {
  const now = Date.now();
  const pub = [ep("g719", "719: Edited", now - 8 * DAY, "https://pub/719.mp3")];
  const boot = [ep("g720", "720: New", now - 2 * HOUR, "https://boot/720.mp3"), ep("g719", "719: Edited", now - 8 * DAY - 11 * HOUR, "https://boot/719.mp3"),
    ep("g100", "100: Ancient", now - 900 * DAY, "https://boot/100.mp3")];
  const merged = mergeSources([], pub, [], audio);
  assert.deepEqual(layerBootleg(merged, boot, [], now).map((e) => e.guid), ["g720"]);
  assert.deepEqual(layerBootleg(merged, boot, bootKnown([boot[2]]), now).map((e) => e.guid), ["g720", "g100"]);
});

test("the edited episode keeps the bootleg's identity (different guids, title within the window)", () => {
  const now = Date.now();
  const stored = bootKnown([ep("boot-771", "771: Title (Unedited)", now - 12 * HOUR, "https://boot/771.mp3")]);
  const pub = [ep("pub-771", "771: Title", now, "https://pub/771.mp3"), ep("pub-770", "770: Older", now - 7 * DAY, "https://pub/770.mp3")];
  const adopted = adoptIdentities(pub, stored);
  assert.deepEqual(adopted.map((e) => e.guid), ["boot-771", "pub-770"]);
  const merged = mergeSources(stored, adopted, [], audio);
  assert.deepEqual([...replacedBootlegs(stored, new Set(merged.map((m) => m.guid)))], ["boot-771"]);
  assert.equal(merged.find((m) => m.guid === "boot-771")!.ep.audioUrl, "https://pub/771.mp3");
});

test("precedence: paid > public > bootleg", () => {
  const now = Date.now();
  const pub = [ep("g1", "1: A", now, "https://pub/1.mp3")], paid = [ep("g1", "1: A", now, "https://paid/1.mp3")], boot = [ep("g1", "1: A", now - 11 * HOUR, "https://boot/1.mp3")];
  const merged = mergeSources([], pub, paid, audio);
  assert.deepEqual(merged.map((m) => m.ep.audioUrl), ["https://paid/1.mp3"]);
  assert.deepEqual(layerBootleg(merged, boot, [], now), []);
  const paidOnly = mergeSources(bootKnown(boot), [], paid, audio);
  assert.deepEqual(paidOnly.map((m) => [m.guid, m.fromPrivate]), [["g1", true]]);
  assert.deepEqual(layerBootleg(paidOnly, boot, bootKnown(boot), now), []);
});

test("position rule; modes; title markers (stale downloads are an app-only concept: the server keeps no files)", () => {
  assert.equal(resetsPosition(false, 1), true); assert.equal(resetsPosition(true, 5000), false); assert.equal(resetsPosition(false, 0), false);
  assert.equal(bootlegMode(undefined), "monitor"); assert.equal(bootlegMode("listen"), "listen"); assert.equal(bootlegMode("x"), "monitor");
  assert.equal(titleKey("771: Title (Unedited)"), titleKey("771: Title")); assert.equal(titleKey("771: Title – Bootleg"), titleKey("771: Title"));
});

const rfc = (ms: number) => new Date(ms).toUTCString();
/** n = 1…newest weekly; bootleg 11 h earlier, longer, other host; `extra` = newest episodes on top (2 h old). */
function atp(kind: "pub" | "boot", newest: number, extra: number[], now: number, token = ""): string {
  let items = "";
  for (const n of extra) items += `<item><guid isPermaLink="false">atp-${n}</guid><title>${n}: Episode ${n}</title><pubDate>${rfc(now - 2 * HOUR)}</pubDate><enclosure url="https://${kind}.example.com/${token}${n}.mp3" type="audio/mpeg"/></item>\n`;
  for (let n = newest; n >= 1; n--) {
    const age = (newest - n) * 7 * DAY + 2 * DAY, date = kind === "boot" ? now - age - 11 * HOUR : now - age;
    items += `<item><guid isPermaLink="false">atp-${n}</guid><title>${n}: Episode ${n}</title><pubDate>${rfc(date)}</pubDate><itunes:duration>${kind === "boot" ? "2:46:00" : "2:25:00"}</itunes:duration><enclosure url="https://${kind}.example.com/${n}.mp3" type="audio/mpeg"/></item>\n`;
  }
  return `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>${kind === "boot" ? "Accidental Tech Podcast: Unedited Live Stream" : "Accidental Tech Podcast"}</title>\n${items}</channel></rss>`;
}

test("API: attach a bootleg feed (monitor), web list marked, edited version replaces it, mode, remove; secret never leaks", async () => {
  const TOKEN = "b00tleg-T0KEN-xyz", now = Date.now();
  let pubBody = atp("pub", 767, [], now), bootBody = atp("boot", 767, [768], now, `${TOKEN}/`);
  const host = await serve((req, res) => {
    res.setHeader("content-type", "application/rss+xml");
    if (req.url === "/pub") return res.end(pubBody);
    if (req.url === `/boot/${TOKEN}.rss`) return res.end(bootBody);
    res.statusCode = 401; res.end();
  });
  const logs = new PassThrough(); let logText = ""; logs.on("data", (c) => (logText += c));
  const ctx = await withAdmin({ SSRF_ALLOW_HOSTS: host.host, LOG_LEVEL: "info" }, { logStream: logs });
  try {
    addUser(ctx, "sam");
    const b = new Browser(ctx); await b.login("sam");
    const sub = (await b.req("POST", "/api/v1/subscriptions", { url: `${host.url}/pub` })).json;
    const secret = `${host.url}/boot/${TOKEN}.rss`;
    const put = (body: unknown) => b.req("PUT", `/api/v1/subscriptions/${sub.id}/bootleg-feed`, body);
    assert.equal((await put({ url: "ftp://x" })).status, 400);
    assert.equal((await put({ url: `${host.url}/pub` })).status, 400, "the public feed itself");
    const wrong = await put({ url: `${host.url}/boot/WRONG-${TOKEN}.rss` });
    assert.equal(wrong.status, 422); assert.ok(!wrong.body.includes(TOKEN));
    assert.equal((await put({ mode: "listen" })).status, 409, "no bootleg feed yet");
    // Attach: monitor by default; only the host is shown.
    const ok = await put({ url: secret });
    assert.equal(ok.status, 200); assert.deepEqual(ok.json.bootlegFeed, { host: host.host, mode: "monitor" });
    for (const path of [`/api/v1/podcasts/${sub.id}`, "/api/v1/library", `/api/v1/podcasts/${sub.id}/bootleg`]) {
      // The feed address is the secret (an episode's own audio URL may carry a token too; browsers already play those since 0.11.1).
      const body = (await b.req("GET", path)).body;
      assert.ok(!body.includes(secret) && !body.includes(`${TOKEN}.rss`), `${path} must not carry the address`);
    }
    // One list: 768 episodes, the not-yet-edited one marked bootleg and presented as the show's.
    let pod = (await b.req("GET", `/api/v1/podcasts/${sub.id}`)).json;
    assert.equal(pod.episodes.length, 768, "no duplicates from 767 shared guids");
    const b768 = pod.episodes.find((e: any) => e.guid === "atp-768");
    assert.equal(b768.bootleg, true); assert.equal(b768.feedId, sub.id);
    assert.equal(pod.episodes.find((e: any) => e.guid === "atp-767").bootleg, undefined, "public beats bootleg");
    assert.deepEqual((await b.req("GET", `/api/v1/podcasts/${sub.id}/bootleg`)).json.episodes.map((e: any) => e.guid), ["atp-768"]);
    // The apps get it through sync, with the mode.
    const phone = await new Device(ctx).login("Phone", "sam");
    let s = (await phone.pull()).json.subscriptions[0].settings;
    assert.equal(s.bootlegFeed, secret); assert.equal(s.bootlegMode, "monitor");
    // Progress on the bootleg is saved under the show's feed and its identity.
    await b.req("POST", `/api/v1/episodes/${b768.id}/progress`, { positionMs: 9000, durationMs: 60000, playing: false, changedAt: Date.now() });
    assert.equal((await b.req("GET", `/api/v1/episodes/${b768.id}`)).json.positionMs, 9000);
    // Another person can't reach it.
    addUser(ctx, "eve"); const eve = new Browser(ctx); await eve.login("eve");
    assert.equal((await eve.req("GET", `/api/v1/episodes/${b768.id}`)).status, 404);
    // Mode.
    await new Promise((r) => setTimeout(r, 3));
    assert.deepEqual((await put({ mode: "listen" })).json.bootlegFeed, { host: host.host, mode: "listen" });
    assert.equal((await phone.pull()).json.subscriptions[0].settings.bootlegMode, "listen");
    assert.equal((await put({ mode: "loud" })).status, 400);
    // The edited episode is out: one row, public audio, not marked.
    pubBody = atp("pub", 767, [768], now);
    await b.req("POST", "/api/v1/refresh", { podcastId: sub.id });
    pod = (await b.req("GET", `/api/v1/podcasts/${sub.id}`)).json;
    assert.equal(pod.episodes.length, 768);
    const e768 = pod.episodes.find((e: any) => e.guid === "atp-768");
    assert.equal(e768.bootleg, undefined); assert.equal(e768.audioUrl, "https://pub.example.com/768.mp3");
    // An app on 0.11.3 pushing other settings doesn't remove it.
    await new Promise((r) => setTimeout(r, 3));
    await phone.push({ subscriptions: [{ feedUrl: `${host.url}/pub`, settings: { speed: 2 }, settingsChangedAt: Date.now() }] });
    assert.equal((await phone.pull()).json.subscriptions[0].settings.bootlegFeed, secret);
    // Remove: settings cleared, row gone, bootleg-only episodes leave.
    bootBody = atp("boot", 767, [769, 768], now, `${TOKEN}/`);
    await b.req("POST", "/api/v1/refresh", { podcastId: sub.id });
    assert.ok((await b.req("GET", `/api/v1/podcasts/${sub.id}`)).json.episodes.some((e: any) => e.guid === "atp-769" && e.bootleg));
    await new Promise((r) => setTimeout(r, 3));
    assert.deepEqual((await put({ url: null })).json, { bootlegFeed: null });
    s = (await phone.pull()).json.subscriptions[0].settings;
    assert.equal(s.bootlegFeed, null); assert.equal(s.bootlegMode, null);
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM feeds WHERE key LIKE 'private:%'")!.n, 0, "its feed row is gone");
    assert.ok(!(await b.req("GET", `/api/v1/podcasts/${sub.id}`)).json.episodes.some((e: any) => e.guid === "atp-769"));
    // Attach again, delete the account: nothing left.
    await new Promise((r) => setTimeout(r, 3));
    await put({ url: secret });
    assert.equal((await phone.req("DELETE", "/api/v1/me", { confirm: "sam" })).status, 200);
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM subscriptions WHERE settings LIKE ?", `%${TOKEN}%`)!.n, 0);
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM feeds WHERE url LIKE ?", `%${TOKEN}%`)!.n, 0);
    assert.ok(!logText.includes(TOKEN), "the address never reaches the log");
  } finally { await ctx.stop(); await host.close(); }
});
