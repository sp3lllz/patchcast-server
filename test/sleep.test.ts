import { test } from "node:test";
import assert from "node:assert/strict";
import { chapterEnd, extended } from "../web/src/sleep.ts";

test("end of chapter: only when played across, hidden chapters don't count, jumps don't", () => {
  const ch = [{ startMs: 0 }, { startMs: 60_000 }, { startMs: 90_000, hidden: true }, { startMs: 120_000 }];
  assert.equal(chapterEnd(ch, 59_800, 60_050), 60_000);
  assert.equal(chapterEnd(ch, 60_000, 60_250), null); // stopped there last time: on to the next one
  assert.equal(chapterEnd(ch, 89_900, 90_100), null);
  assert.equal(chapterEnd(ch, null, 60_100), null);
  assert.equal(chapterEnd(ch, 30_000, 60_100), null); // a jump
  assert.equal(chapterEnd(ch, 500_000, 500_250), null); // last chapter: ends with the episode
});
test("add 5 minutes", () => { assert.equal(extended(1_000_000, 900_000), 1_300_000); assert.equal(extended(1_000, 900_000), 1_200_000); });
