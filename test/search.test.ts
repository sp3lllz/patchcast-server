import test from "node:test";
import assert from "node:assert/strict";
import { uniqueFeeds } from "../src/urls.ts";

// The directory lists some feeds twice (real result for "ATP"); clients key their result list by feed.
test("search results list each feed once, first listing wins", () => {
  const out = uniqueFeeds([
    { feedUrl: "https://rss.libsyn.com/shows/66156/destinations/265684.xml", title: "Accidental Tech Podcast" },
    { feedUrl: "https://rss.libsyn.com/shows/66156/destinations/265684.xml", title: "Accidental Tech Podcast (copy)" },
    { feedUrl: "https://example.com/other.xml", title: "Other" },
  ]);
  assert.deepEqual(out.map((x) => x.title), ["Accidental Tech Podcast", "Other"]);
});

test("same feed over http/https or with a trailing slash is one result", () => {
  assert.equal(uniqueFeeds([{ feedUrl: "http://example.com/feed/" }, { feedUrl: "https://www.example.com/feed" }]).length, 1);
});
