/**
 * 0.13.0 playlists for the web player: the same rules and order as the apps (Playlists.kt / Playlists.swift), applied to the
 * library the server knows. A playlist is the user setting `playlist.<id>` (see settings.ts → cleanPlaylist). "Downloaded only"
 * means downloaded on a device; the browser has no downloads, so that rule is ignored here (the page says so).
 */
import { feedKey } from "./urls.ts";

export interface PlaylistRules { unplayedOnly?: boolean; downloadedOnly?: boolean; podcasts?: string[]; minMinutes?: number | null; maxMinutes?: number | null; maxAgeDays?: number | null; medium?: "audio" | "video" | null }
export interface Playlist { id: string; name: string; sort: "newest" | "oldest" | "shortest" | "longest"; autoQueue: boolean; rules: PlaylistRules }
export interface Candidate { id: number; feedUrl: string; played: boolean; durationMs: number | null; pubDate: number | null; mime: string | null; audioUrl: string }

/** The live playlists among the user's settings (tombstones and invalid values left out), by name. */
export function playlistsFrom(settings: { key?: unknown; value?: unknown }[]): Playlist[] {
  const out: Playlist[] = [];
  for (const s of settings) {
    if (typeof s.key !== "string" || !s.key.startsWith("playlist.") || typeof s.value !== "string") continue;
    let v: any; try { v = JSON.parse(s.value); } catch { continue; }
    if (!v || typeof v.name !== "string" || !v.name.trim()) continue;
    out.push({ id: s.key.slice(9), name: v.name.trim(), sort: ["newest", "oldest", "shortest", "longest"].includes(v.sort) ? v.sort : "newest", autoQueue: v.autoQueue === true, rules: v.rules && typeof v.rules === "object" ? v.rules : {} });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
}

const isVideo = (mime: string | null, url: string) => mime ? mime.toLowerCase().startsWith("video/") : /\.(mp4|m4v|mov|webm|mkv)(\?|$)/i.test(url);

export function selectPlaylist(p: Playlist, all: Candidate[], now: number, limit = 500): Candidate[] {
  const r = p.rules;
  const keys = Array.isArray(r.podcasts) && r.podcasts.length ? new Set(r.podcasts.filter((u) => typeof u === "string").map(feedKey)) : null;
  const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const min = n(r.minMinutes), max = n(r.maxMinutes), age = n(r.maxAgeDays);
  const hit = all.filter((c) => {
    if (r.unplayedOnly === true && c.played) return false;
    if (keys && !keys.has(feedKey(c.feedUrl))) return false;
    const mins = c.durationMs == null ? null : c.durationMs / 60_000;
    if (min != null && (mins == null || mins < min)) return false;
    if (max != null && (mins == null || mins > max)) return false;
    if (age != null && (c.pubDate == null || c.pubDate < now - age * 86_400_000)) return false;
    if (r.medium === "video" && !isVideo(c.mime, c.audioUrl)) return false;
    if (r.medium === "audio" && isVideo(c.mime, c.audioUrl)) return false;
    return true;
  });
  const by = (f: (a: Candidate, b: Candidate) => number) => hit.sort(f);
  switch (p.sort) {
    case "oldest": by((a, b) => (a.pubDate ?? Infinity) - (b.pubDate ?? Infinity) || a.id - b.id); break;
    case "shortest": by((a, b) => (a.durationMs ?? Infinity) - (b.durationMs ?? Infinity) || (b.pubDate ?? 0) - (a.pubDate ?? 0)); break;
    case "longest": by((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1) || (b.pubDate ?? 0) - (a.pubDate ?? 0)); break;
    default: by((a, b) => (b.pubDate ?? 0) - (a.pubDate ?? 0) || b.id - a.id);
  }
  return hit.slice(0, limit);
}
