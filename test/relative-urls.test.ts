import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFeed, resolveUrls } from "../src/feed.ts";

// 0.12.0 bug hunt: relative enclosure/artwork/chapter addresses made the server drop those episodes (not http(s)), so the
// web player didn't list them. They are resolved against the feed's final address, like the apps do.
const XML = `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel>
<title>Rel</title><itunes:image href="/art.jpg"/><link>/home</link>
<item><title>One</title><guid>1</guid><enclosure url="media/ep1.mp3" type="audio/mpeg"/><itunes:image href="//cdn.example.org/e.jpg"/>
<podcast:chapters url="/ch/1.json" type="application/json+chapters"/><link>../ep/1</link></item>
<item><title>Two</title><guid>2</guid><enclosure url="https://other.example.com/2.mp3" type="audio/mpeg"/></item>
</channel></rss>`;

test("relative addresses resolve against the feed address; absolute ones and guids stay", () => {
  const f = resolveUrls(parseFeed(XML), "https://example.com/show/feed.xml");
  assert.equal(f.image, "https://example.com/art.jpg");
  assert.equal(f.link, "https://example.com/home");
  const e = f.episodes[0];
  assert.deepEqual([e.audioUrl, e.image, e.chaptersUrl, e.link, e.guid],
    ["https://example.com/show/media/ep1.mp3", "https://cdn.example.org/e.jpg", "https://example.com/ch/1.json", "https://example.com/ep/1", "1"]);
  assert.equal(f.episodes[1].audioUrl, "https://other.example.com/2.mp3");
  assert.equal(resolveUrls(parseFeed(XML), "not a url").episodes[0].audioUrl, "media/ep1.mp3", "a bad base changes nothing");
});
