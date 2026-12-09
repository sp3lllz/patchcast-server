// 26.12.1 (0.13.1 item 5): search across the library: episode titles, show names, show notes (their visible text, not the HTML) and
// transcripts. Same rules as the apps (PatchcastCore LibrarySearch.swift, Android LibrarySearch.kt).
import { stripTags } from "./feed.ts";

export type HitKind = "title" | "show" | "notes" | "transcript";
export interface Hit { episodeId: number; kind: HitKind; snippet: string; atMs: number | null; pubDate: number | null }
export interface TLine { startMs: number | null; endMs?: number | null; speaker: string | null; text: string }

const ORDER: Record<HitKind, number> = { title: 0, show: 1, notes: 2, transcript: 3 };
export const MAX_TRANSCRIPT_LINES = 3, MAX_HITS = 100;

/** Lower case, no accents; one character in, one out, so positions in the folded text match the original. */
export const fold = (s: string) => Array.from(s, (c) => { const d = c.normalize("NFD").replace(/\p{Mn}+/gu, "").toLowerCase(); return d.length === 1 ? d : c.toLowerCase(); }).join("");
export const term = (raw: string): string | null => { const t = fold(raw.trim()); return t.length >= 2 ? t : null; };
export const matches = (text: string, t: string) => fold(text).includes(fold(t));

export function snippet(text: string, t: string, radius = 60): string {
  const flat = text.split(/\s+/).filter(Boolean).join(" ");
  const start = fold(flat).indexOf(fold(t));
  if (start < 0) return flat.slice(0, radius * 2);
  const from = Math.max(0, start - radius), to = Math.min(flat.length, start + t.length + radius);
  return (from > 0 ? "…" : "") + flat.slice(from, to).trim() + (to < flat.length ? "…" : "");
}

export function notesSnippet(html: string | null | undefined, t: string): string | null {
  const text = html ? stripTags(html) : "";
  return matches(text, t) ? snippet(text, t) : null;
}

export function transcriptHits(tr: { timed: boolean; lines: TLine[] }, episodeId: number, pubDate: number | null, t: string): Hit[] {
  const out: Hit[] = [];
  for (const l of tr.lines) {
    if (out.length >= MAX_TRANSCRIPT_LINES) break;
    const text = [l.speaker, l.text].filter(Boolean).join(": ");
    if (matches(text, t)) out.push({ episodeId, kind: "transcript", snippet: snippet(text, t), atMs: tr.timed ? l.startMs : null, pubDate });
  }
  return out;
}

export const ordered = (hits: Hit[]) => [...hits].sort((a, b) =>
  ORDER[a.kind] - ORDER[b.kind] || (b.pubDate ?? 0) - (a.pubDate ?? 0) || a.episodeId - b.episodeId || (a.atMs ?? 0) - (b.atMs ?? 0));
