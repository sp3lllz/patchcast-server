import type { Mark } from "./introoutro.ts";
/** Sleep timer extras (26.12.2, same rules as the apps' SleepRules.kt / SleepRules.swift). Times in ms. */
export const EXTEND_MS = 5 * 60_000;
/** The end of the chapter being listened to, when playback (not a jump) just went across it. The last chapter ends with the episode. */
export function chapterEnd(chapters: Mark[], prev: number | null, pos: number): number | null {
  if (prev === null || pos <= prev || pos - prev > 5_000) return null;
  const hit = chapters.filter((c) => !c.hidden && c.startMs > prev && c.startMs <= pos).map((c) => c.startMs);
  return hit.length ? Math.min(...hit) : null;
}
/** Five more minutes on a running timer. */
export const extended = (at: number, now: number) => Math.max(at, now) + EXTEND_MS;
