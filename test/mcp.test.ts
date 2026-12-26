import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { addUser, Browser, Device, withAdmin, type Ctx } from "./helpers.ts";
import { cleanChapters, cleanTranscript } from "../src/autocontent.ts";

const DAY = 86_400_000;
const rpc = (method: string, params?: any, id: number | null = 1) => ({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) });
const call = (name: string, args: any = {}) => rpc("tools/call", { name, arguments: args });

let ctx: Ctx, agent: Device, other: Device;
let userA = 0, userB = 0, now = 0;
const ids: Record<string, number> = {};

function addEpisode(feedId: number, guid: string, title: string, pubDate: number, extra: Record<string, any> = {}) {
  const e = { audio_url: `https://cdn.example.com/${guid}.mp3`, transcripts: null, transcript_source: null, chapters: null, chapters_source: "none", ...extra };
  ids[guid] = Number(ctx.db.run(`INSERT INTO episodes(feed_id,guid,title,audio_url,pub_date,first_seen,transcripts,transcript_source,chapters,chapters_source,duration_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,3600000)`, feedId, guid, title, e.audio_url, pubDate, now, e.transcripts, e.transcript_source, e.chapters, e.chapters_source).lastInsertRowid);
}
function subscribe(user: number, key: string, url: string, title: string) {
  ctx.db.run("INSERT INTO subscriptions(user_id,feed_key,feed_url,title,settings,added_at,changed_at,rev,updated_at) VALUES(?,?,?,?, '{}',?,?,1,?)", user, key, url, title, now, now, now);
}

before(async () => {
  now = Date.now();
  ctx = await withAdmin({ MCP_ENABLED: "1" });
  userA = ctx.db.get("SELECT id FROM users WHERE username='patch'")!.id;
  userB = addUser(ctx, "sam");
  const feed = Number(ctx.db.run("INSERT INTO feeds(key,url,title) VALUES('example.com/show','https://example.com/show','The Show')").lastInsertRowid);
  subscribe(userA, "example.com/show", "https://example.com/show", "The Show");
  addEpisode(feed, "bare", "No extras", now - 1 * DAY);
  addEpisode(feed, "withT", "Has a publisher transcript", now - 2 * DAY, { transcripts: JSON.stringify([{ url: "https://example.com/t.vtt", type: "text/vtt" }]), transcript_source: "vtt" });
  addEpisode(feed, "withC", "Has publisher chapters", now - 3 * DAY, { chapters: JSON.stringify([{ startMs: 0, title: "Intro" }]), chapters_source: "json" });
  addEpisode(feed, "old", "A month ago", now - 30 * DAY);
  agent = await new Device(ctx).login("agent");
  const sam = ctx.db.get("SELECT username FROM users WHERE id=?", userB)!.username;
  other = await new Device(ctx).login("sam agent", sam);
});
after(async () => { await ctx.stop(); });

const post = (d: Device, body: any) => d.req("POST", "/mcp", body);
const tool = async (d: Device, name: string, args: any = {}) => {
  const r = await post(d, call(name, args));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const res = r.json.result;
  return { error: !!res.isError, data: res.isError ? res.content[0].text : JSON.parse(res.content[0].text) };
};

describe("MCP server (26.12.4)", () => {
  test("off unless MCP_ENABLED is set", async () => {
    const off = await withAdmin();
    const d = await new Device(off).login("agent");
    assert.equal((await d.req("POST", "/mcp", rpc("ping"))).status, 404);
    await off.stop();
  });

  test("device tokens only: no credentials 401, a browser session 403, GET 405", async () => {
    const none = await ctx.app.inject({ method: "POST", url: "/mcp", payload: rpc("ping") });
    assert.equal(none.statusCode, 401);
    const b = new Browser(ctx); await b.login("patch");
    assert.equal((await b.req("POST", "/mcp", rpc("ping"))).status, 403);
    assert.equal((await agent.req("GET", "/mcp")).status, 405);
    const cross = await ctx.app.inject({ method: "POST", url: "/mcp", payload: rpc("ping"), headers: { authorization: `Bearer ${agent.token}`, origin: "https://evil.example" } });
    assert.equal(cross.statusCode, 403);
  });

  test("the protocol: initialize, ping, tools/list, notifications get 202, unknown methods and tools are errors, batches work", async () => {
    const init = (await post(agent, rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }))).json.result;
    assert.equal(init.protocolVersion, "2025-03-26");
    assert.equal(init.serverInfo.name, "patchcast-server");
    assert.ok(init.capabilities.tools);
    assert.equal((await post(agent, rpc("initialize", { protocolVersion: "1999-01-01" }))).json.result.protocolVersion, "2025-06-18");
    assert.deepEqual((await post(agent, rpc("ping"))).json.result, {});
    const names = (await post(agent, rpc("tools/list"))).json.result.tools.map((t: any) => t.name);
    assert.deepEqual(names, ["list_episodes", "get_episode", "get_transcript", "submit_transcript", "submit_chapters", "clear_generated"]);
    const raw = (body: any) => ctx.app.inject({ method: "POST", url: "/mcp", payload: body, headers: { authorization: `Bearer ${agent.token}` } });
    const note = await raw(rpc("notifications/initialized", undefined, null));
    assert.deepEqual([note.statusCode, note.body], [202, ""]);
    assert.equal((await post(agent, rpc("nope"))).json.error.code, -32601);
    assert.equal((await post(agent, call("nope"))).json.error.code, -32602);
    assert.equal((await post(agent, { hello: 1 })).json.error.code, -32600);
    const batch = (await raw([rpc("ping", undefined, 1), rpc("tools/list", undefined, 2), rpc("notifications/initialized", undefined, null)])).json() as any[];
    assert.deepEqual(batch.map((x) => x.id), [1, 2]);
    assert.equal((await raw([rpc("notifications/initialized", undefined, null)])).statusCode, 202, "a batch of only notifications");
  });

  test("list_episodes: recent, dates, queue and the missing filter", async () => {
    let r = (await tool(agent, "list_episodes")).data;
    assert.deepEqual(r.episodes.map((e: any) => e.title), ["No extras", "Has a publisher transcript", "Has publisher chapters"], "last 7 days, newest first");
    const byTitle = Object.fromEntries(r.episodes.map((e: any) => [e.title, e]));
    assert.equal(byTitle["Has a publisher transcript"].transcript, "publisher");
    assert.equal(byTitle["Has publisher chapters"].chapters, "publisher");
    assert.equal(byTitle["No extras"].transcript, "none");
    r = (await tool(agent, "list_episodes", { missing: "transcript" })).data;
    assert.deepEqual(r.episodes.map((e: any) => e.title), ["No extras", "Has publisher chapters"]);
    r = (await tool(agent, "list_episodes", { missing: "chapters" })).data;
    assert.deepEqual(r.episodes.map((e: any) => e.title), ["No extras", "Has a publisher transcript"]);
    const d = new Date(now - 30 * DAY).toISOString().slice(0, 10);
    r = (await tool(agent, "list_episodes", { scope: "dates", from: d, to: d, missing: "any" })).data;
    assert.deepEqual(r.episodes.map((e: any) => e.title), ["A month ago"]);
    assert.ok((await tool(agent, "list_episodes", { scope: "dates", from: "yesterday" })).error);
    assert.equal((await tool(agent, "list_episodes", { limit: 1 })).data.episodes.length, 1);
    ctx.db.run("INSERT INTO queue_items(user_id,feed_key,guid,feed_url,title,added_at,ord,rev,updated_at) VALUES(?,?,?,?,?,?,0,1,?)", userA, "example.com/show", "old", "https://example.com/show", "A month ago", now, now);
    r = (await tool(agent, "list_episodes", { scope: "queue" })).data;
    assert.deepEqual(r.episodes.map((e: any) => e.title), ["A month ago"]);
    assert.equal((await tool(other, "list_episodes")).data.episodes.length, 0, "another person's library is not visible");
  });

  test("get_episode: details and the server's own audio address (never the feed's)", async () => {
    const { data } = await tool(agent, "get_episode", { episode_id: ids.bare });
    assert.equal(data.title, "No extras");
    assert.equal(data.audio.url, `http://localhost/api/v1/audio/${ids.bare}`);
    assert.ok(!JSON.stringify(data).includes("cdn.example.com"), "the episode's own audio address stays private");
    assert.equal(data.chapters, "none");
    assert.equal((await tool(agent, "get_episode", { episode_id: ids.withC })).data.chapters, "publisher");
    assert.ok((await tool(other, "get_episode", { episode_id: ids.bare })).error, "someone else's episode");
    assert.ok((await tool(agent, "get_episode", { episode_id: 9999 })).error);
    assert.ok((await tool(agent, "get_episode", { episode_id: "1" })).error);
  });

  test("a generated transcript is served as the fallback, marked auto, and the publisher's always wins", async () => {
    const lines = [{ startMs: 5000, endMs: 9000, speaker: "Host", text: "Welcome back." }, { startMs: 0, endMs: 4000, text: "  Hello \u0007there  " }];
    const saved = await tool(agent, "submit_transcript", { episode_id: ids.bare, lines, model: "whisper-test", language: "en" });
    assert.deepEqual(saved.data, { saved: true, lines: 2, timed: true });
    const t = (await agent.req("GET", `/api/v1/episodes/${ids.bare}/transcript`)).json;
    assert.equal(t.source, "auto");
    assert.deepEqual(t.lines.map((l: any) => l.text), ["Hello there", "Welcome back."], "sorted by time, control characters removed");
    assert.equal((await agent.req("GET", `/api/v1/episodes/${ids.bare}`)).json.hasTranscript, true);
    assert.equal((await tool(agent, "list_episodes", { missing: "any" })).data.episodes.find((e: any) => e.title === "No extras").transcript, "auto");
    const read = (await tool(agent, "get_transcript", { episode_id: ids.bare, max_lines: 1 })).data;
    assert.deepEqual([read.source, read.totalLines, read.lines.length, read.next], ["auto", 2, 1, 1]);
    const vtt = await tool(agent, "submit_transcript", { episode_id: ids.bare, text: "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nFrom a caption file" });
    assert.equal(vtt.data.lines, 1, "replaces the earlier one; WebVTT is detected");
    const refused = await tool(agent, "submit_transcript", { episode_id: ids.withT, lines: [{ text: "x" }] });
    assert.ok(refused.error && /publisher/.test(refused.data));
    assert.ok((await tool(agent, "submit_transcript", { episode_id: ids.bare, lines: [] })).error);
    assert.ok((await tool(agent, "submit_transcript", { episode_id: ids.bare, text: "x", lines: [{ text: "y" }] })).error);
    assert.ok((await tool(agent, "submit_transcript", { episode_id: ids.bare, text: "x", format: "docx" })).error);
    assert.equal((await other.req("GET", `/api/v1/episodes/${ids.bare}/transcript`)).status, 404, "not visible to someone without the show");
  });

  test("generated chapters are served with source auto; ads are flagged; the publisher's always win; the other person's are separate", async () => {
    const before = (await agent.req("GET", `/api/v1/episodes/${ids.bare}/chapters`)).json;
    assert.deepEqual([before.source, before.chapters.length], ["none", 0], "unchanged for a client that never heard of this");
    const chapters = [{ startMs: 600000, title: "Ad: Acme", ad: true }, { startMs: 0, title: "Intro" }, { startMs: 660000, title: "Main topic" }];
    assert.deepEqual((await tool(agent, "submit_chapters", { episode_id: ids.bare, chapters, model: "m" })).data, { saved: true, chapters: 3, ads: 1 });
    const c = (await agent.req("GET", `/api/v1/episodes/${ids.bare}/chapters`)).json;
    assert.equal(c.source, "auto");
    assert.deepEqual(c.chapters.map((x: any) => [x.startMs, x.title, !!x.ad, x.auto]), [[0, "Intro", false, true], [600000, "Ad: Acme", true, true], [660000, "Main topic", false, true]]);
    const refused = await tool(agent, "submit_chapters", { episode_id: ids.withC, chapters: [{ startMs: 0, title: "Mine" }] });
    assert.ok(refused.error && /publisher/.test(refused.data));
    const pub = (await agent.req("GET", `/api/v1/episodes/${ids.withC}/chapters`)).json;
    assert.deepEqual([pub.source, pub.chapters[0].title, pub.chapters[0].auto], ["json", "Intro", undefined]);
    for (const bad of [[], [{ startMs: -1, title: "x" }], [{ startMs: 1.5, title: "x" }], "no", [{ title: "x" }], Array.from({ length: 201 }, (_, i) => ({ startMs: i, title: "x" }))])
      assert.ok((await tool(agent, "submit_chapters", { episode_id: ids.bare, chapters: bad })).error, JSON.stringify(bad).slice(0, 40));
    assert.equal((await agent.req("GET", `/api/v1/episodes/${ids.bare}/chapters`)).json.chapters.length, 3, "bad submissions change nothing");
    subscribe(userB, "example.com/show", "https://example.com/show", "The Show");
    assert.equal((await other.req("GET", `/api/v1/episodes/${ids.bare}/chapters`)).json.source, "none", "generated content is per person");
    assert.ok((await tool(other, "get_transcript", { episode_id: ids.bare })).error);
  });

  test("a generated result is ignored once the feed points at a different audio file, and clear_generated removes it", async () => {
    ctx.db.run("UPDATE episodes SET audio_url='https://cdn.example.com/bare-v2.mp3' WHERE id=?", ids.bare);
    assert.equal((await agent.req("GET", `/api/v1/episodes/${ids.bare}/chapters`)).json.source, "none");
    assert.equal((await agent.req("GET", `/api/v1/episodes/${ids.bare}/transcript`)).status, 404);
    ctx.db.run("UPDATE episodes SET audio_url='https://cdn.example.com/bare.mp3' WHERE id=?", ids.bare);
    assert.equal((await agent.req("GET", `/api/v1/episodes/${ids.bare}/chapters`)).json.source, "auto");
    await tool(agent, "clear_generated", { episode_id: ids.bare, what: "chapters" });
    assert.equal((await agent.req("GET", `/api/v1/episodes/${ids.bare}/chapters`)).json.source, "none");
    assert.equal((await agent.req("GET", `/api/v1/episodes/${ids.bare}/transcript`)).json.source, "auto", "only the chapters were cleared");
    await tool(agent, "clear_generated", { episode_id: ids.bare });
    assert.equal((await agent.req("GET", `/api/v1/episodes/${ids.bare}/transcript`)).status, 404);
    assert.ok((await tool(agent, "clear_generated", { episode_id: ids.bare, what: "x" })).error);
  });

  test("deleting the account removes generated content", async () => {
    await tool(other, "submit_chapters", { episode_id: ids.bare, chapters: [{ startMs: 0, title: "Hi" }] });
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM auto_content WHERE user_id=?", userB)!.n, 1);
    ctx.db.run("DELETE FROM users WHERE id=?", userB);
    assert.equal(ctx.db.get("SELECT COUNT(*) n FROM auto_content WHERE user_id=?", userB)!.n, 0);
  });
});

describe("cleaning what an agent sends", () => {
  test("chapters: sorted, de-duplicated, titles cleaned and capped", () => {
    const c = cleanChapters([{ startMs: 5, title: "  b\u0000 " }, { startMs: 5, title: "dup" }, { startMs: 1, title: "" }, { startMs: 9, title: "x".repeat(500), ad: true }]);
    assert.deepEqual(c.map((x) => [x.startMs, x.title.length > 100 ? "long" : x.title]), [[1, "Chapter 1"], [5, "b"], [9, "long"]]);
    assert.ok(c[2].title.length <= 120);
    assert.ok(c.every((x) => x.auto === true));
    assert.equal(c[2].ad, true);
  });
  test("transcripts: lines need text; untimed is allowed; plain text splits into paragraphs", () => {
    assert.deepEqual(cleanTranscript({ lines: [{ text: "a" }, { text: "   " }, { text: "b", startMs: null }] }).lines.map((l) => l.text), ["a", "b"]);
    assert.equal(cleanTranscript({ lines: [{ text: "a" }] }).timed, false);
    assert.equal(cleanTranscript({ text: "One.\n\nTwo.", format: "text" }).lines.length, 2);
    assert.throws(() => cleanTranscript({ lines: [{ text: "a", startMs: -5 }] }));
  });
});

test("MCP: an account can hold generated content for 5000 episodes, not more", async () => {
  const c = await withAdmin({ MCP_ENABLED: "1" });
  try {
    const uid = c.db.get("SELECT id FROM users WHERE username='patch'")!.id as number;
    const feed = Number(c.db.run("INSERT INTO feeds(key,url,title) VALUES('k','https://example.com/k','K')").lastInsertRowid);
    c.db.run("INSERT INTO subscriptions(user_id,feed_key,feed_url,title,settings,added_at,changed_at,rev,updated_at) VALUES(?,?,?,?, '{}',1,1,1,1)", uid, "k", "https://example.com/k", "K");
    let last = 0;
    c.db.tx(() => {
      for (let i = 0; i <= 5000; i++) {
        last = Number(c.db.run("INSERT INTO episodes(feed_id,guid,title,audio_url,pub_date,first_seen,chapters_source) VALUES(?,?,?,?,?,1,'none')", feed, `g${i}`, `G${i}`, `https://x.example.com/${i}.mp3`, Date.now()).lastInsertRowid);
        if (i < 5000) c.db.run("INSERT INTO auto_content(user_id,episode_id,audio_url,chapters) VALUES(?,?,?, '[]')", uid, last, `https://x.example.com/${i}.mp3`);
      }
    });
    const d = await new Device(c).login("agent");
    const r = await d.req("POST", "/mcp", call("submit_chapters", { episode_id: last, chapters: [{ startMs: 0, title: "x" }] }));
    assert.equal(r.json.result.isError, true);
    assert.match(r.json.result.content[0].text, /5000/);
    // An episode that already has content can still be replaced.
    const first = c.db.get("SELECT episode_id FROM auto_content WHERE user_id=? LIMIT 1", uid)!.episode_id as number;
    const ok = await d.req("POST", "/mcp", call("submit_chapters", { episode_id: first, chapters: [{ startMs: 0, title: "x" }] }));
    assert.ok(!ok.json.result.isError, JSON.stringify(ok.json));
  } finally { await c.stop(); }
});
