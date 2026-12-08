/** 0.13.0 skip intro / outro (same rules as the apps' IntroOutro.kt / IntroOutro.swift). Times in ms. */
export interface Mark { startMs: number; hidden?: boolean }
const SNAP = 15_000, STEP = 15_000;
const snap = (t: number, ch: Mark[]) => {
  let best: number | null = null;
  for (const c of ch) if (!c.hidden && c.startMs > 0 && Math.abs(c.startMs - t) <= SNAP && (best === null || Math.abs(c.startMs - t) < Math.abs(best - t))) best = c.startMs;
  return best;
};
export function introPoint(sec: number | null | undefined, durationMs: number, ch: Mark[]): number | null {
  const t = Math.min(Math.max(sec ?? 0, 0), 600) * 1000;
  if (t <= 0 || (durationMs > 0 && t >= durationMs / 2)) return null;
  const s = snap(t, ch);
  return s !== null && (durationMs <= 0 || s < durationMs / 2) ? s : t;
}
export function outroPoint(sec: number | null | undefined, durationMs: number, ch: Mark[]): number | null {
  const len = Math.min(Math.max(sec ?? 0, 0), 600) * 1000;
  if (len <= 0 || durationMs <= 0 || len >= durationMs / 2) return null;
  const t = durationMs - len, s = snap(t, ch);
  return s !== null && s > durationMs / 2 && s < durationMs ? s : t;
}
/** Playback (not a jump) moved across the outro point. */
export const crossed = (prev: number | null, pos: number, at: number | null) => at !== null && prev !== null && prev < at && pos >= at && pos - prev <= STEP;
