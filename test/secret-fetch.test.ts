import { test } from "node:test";
import assert from "node:assert/strict";
import { serve, withAdmin, rss } from "./helpers.ts";
import { privateKey } from "../src/privatefeed.ts";

// 0.12.1: a private (paid) or bootleg feed address carries the person's token. When its https request failed (403/404, or a
// TLS error an attacker can cause) the server retried it over plain http, sending the token unencrypted. Same fix in the apps.
test("private feeds are never retried over plain http; public feeds keep the fallback", async () => {
  const seen: string[] = [];
  const host = await serve((req, res) => { seen.push(req.url!); res.writeHead(200, { "content-type": "application/rss+xml" }); res.end(rss([{ guid: "a" }])); });
  const ctx = await withAdmin({ SSRF_ALLOW_HOSTS: host.host });
  try {
    // https to a plain-http port fails at the TLS level, which is what triggers the fallback.
    const secret = `https://${host.host}/private/T0KEN.xml`, pub = `https://${host.host}/feed.xml`;
    const pid = Number(ctx.db.run("INSERT INTO feeds(key,url,title) VALUES(?,?,?)", privateKey(secret), secret, null).lastInsertRowid);
    const err = await ctx.feeds.refreshFeed(pid);
    assert.ok(err, "the private feed's https request failed");
    assert.deepEqual(seen, [], "the token never went over http");
    const fid = Number(ctx.db.run("INSERT INTO feeds(key,url,title) VALUES(?,?,?)", "x/feed.xml", pub, null).lastInsertRowid);
    assert.equal(await ctx.feeds.refreshFeed(fid), null, "public feed: http fallback still works");
    assert.deepEqual(seen, ["/feed.xml"]);
  } finally { ctx.stop(); await host.close(); }
});
