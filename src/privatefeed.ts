import { createHash } from "node:crypto";
import type { Db } from "./db.ts";
import { feedKey } from "./urls.ts";

/**
 * The server keeps a private feed's episodes in its own `feeds` row (so the web player can play them), under a key made from a hash
 * of the address: the address itself is in that row's url column only, never in a key, log line or answer.
 */
export const privateKey = (url: string) => "private:" + createHash("sha256").update(url).digest("hex").slice(0, 32);

/** Private (and, 0.11.4, bootleg) feed keys still attached to some active subscription (url by key). */
export function attachedPrivateFeeds(db: Db): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of db.all("SELECT settings FROM subscriptions WHERE deleted=0 AND (settings LIKE '%privateFeed%' OR settings LIKE '%bootlegFeed%')")) {
    const s = JSON.parse(r.settings);
    // 0.11.4: a bootleg feed gets its own row the same way (same secrecy).
    for (const u of [s.privateFeed, s.bootlegFeed]) if (typeof u === "string") out.set(privateKey(u), u);
  }
  return out;
}

/** Removes private feed rows (and their episodes) nobody has attached any more: replaced, removed, unsubscribed, account deleted. */
export function dropOrphanPrivateFeeds(db: Db): number {
  const keep = attachedPrivateFeeds(db);
  let n = 0;
  for (const f of db.all("SELECT id, key FROM feeds WHERE key LIKE 'private:%'")) {
    if (!keep.has(f.key)) { db.run("DELETE FROM feeds WHERE id=?", f.id); n++; }
  }
  return n;
}

/**
 * v0.11.1 F3: a paid/private feed attached to a podcast the person already follows (decided by Patch, 28 Nov 2026).
 * One show, two sources. The PRIVATE feed always wins: for an episode found in both, its enclosure (the ad-free audio) is used;
 * premium-only (bonus) and public-only episodes all stay in the one episode list. Pairing is only ever an explicit action.
 *
 * Same rules and test cases in PatchcastCore (`Feed/PrivateFeed.swift`) and Android (`feed/PrivateFeed.kt`).
 *
 * An episode keeps the identity (guid) it was first stored with, so positions, played state, queue and history never move or
 * duplicate when the preferred source changes:
 *  - a public episode with a private twin keeps the public guid and gets the private audio;
 *  - a private episode seen first (early access) keeps its private guid; when the public copy appears later it joins that row.
 * Twins are found by guid, then the same enclosure URL, then the same title (ad-free/premium markers ignored) published within
 * 10 days of each other. When two candidates are equally good nothing is merged: both stay visible (never hides an episode).
 */
/**
 * The per-show setting `privateFeed`: the private feed's address, exactly as the person pasted it (it usually carries their own
 * token, so it is a secret: never logged, never in error messages, never sent to browsers; only the apps get it, through sync).
 * http(s), ≤ 2048 characters, not the public feed itself. null = none.
 */
export function cleanPrivateFeed(v: unknown, publicUrl?: string): string | null | undefined {
  if (v === null) return null;
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!s || s.length > 2048) return undefined;
  let u: URL;
  try { u = new URL(s); } catch { return undefined; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  if (publicUrl && feedKey(s) === feedKey(publicUrl)) return undefined;
  return s;
}

/** What browsers see instead of the address: only whether one is set, and its host (to recognise it). */
export function privateFeedOut(v: unknown): { host: string } | null {
  if (typeof v !== "string") return null;
  try { return { host: new URL(v).host }; } catch { return null; }
}
/** Per-show settings for the web client: everything except the private and bootleg feeds' addresses. */
export function settingsForBrowser(json: string): Record<string, unknown> {
  const s = JSON.parse(json);
  delete s.privateFeed;
  delete s.bootlegFeed;
  return s;
}
/** 0.11.4: the bootleg feed for browsers: its host and mode only. */
export function bootlegFeedOut(settings: Record<string, unknown>): { host: string; mode: "monitor" | "listen" } | null {
  const h = privateFeedOut(settings.bootlegFeed);
  return h ? { host: h.host, mode: settings.bootlegMode === "listen" ? "listen" : "monitor" } : null;
}

export interface SourceEp { guid: string; title: string; pubDate: number | null; audioUrl: string }
/** An episode already stored for the show: its identity, and whether its audio came from the private feed. */
export interface KnownEp { guid: string; title: string; pubDate: number | null; audioUrl: string; fromPrivate: boolean; /** 0.11.4 */ fromBootleg?: boolean }
export interface Merged<E> { guid: string; ep: E; fromPrivate: boolean }

const DAY = 86_400_000, WINDOW = 10 * DAY;
const MARKERS = /\b(ad[\s-]?free|no ads|premium|early access|patreon|supercast|members?(?:[\s'’]s)? (?:only|edition|version)|subscriber (?:only|edition|version)|unedited|bootleg|live ?stream)\b/g;

/** Title for comparing sources: lower case, no accents, no punctuation, no "ad-free"/"premium" markers, nor (0.11.4) "unedited"/"bootleg"/"live stream". */
export function titleKey(t: string): string {
  return t.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(MARKERS, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** The best twin among candidates, or null (none, or two equally good ones). */
export function twin<T extends { guid: string; title: string; pubDate: number | null; audioUrl: string }>(e: SourceEp, list: T[], taken: Set<string>): T | null {
  const free = list.filter((c) => !taken.has(c.guid));
  const byGuid = free.find((c) => c.guid === e.guid);
  if (byGuid) return byGuid;
  const byUrl = free.filter((c) => c.audioUrl === e.audioUrl);
  if (byUrl.length === 1) return byUrl[0];
  const k = titleKey(e.title);
  if (!k) return null;
  const same = free.filter((c) => titleKey(c.title) === k);
  const dated = same.filter((c) => e.pubDate == null || c.pubDate == null || Math.abs(c.pubDate - e.pubDate) <= WINDOW);
  if (dated.length <= 1) return dated[0] ?? null;
  const gap = (c: T) => (e.pubDate == null || c.pubDate == null ? Infinity : Math.abs(c.pubDate - e.pubDate));
  const sorted = [...dated].sort((a, b) => gap(a) - gap(b));
  return gap(sorted[0]) < gap(sorted[1]) ? sorted[0] : null;
}

/**
 * What to store after a refresh. `known` = the show's stored episodes; `pub` = the public feed now; `priv` = the private feed now
 * ([] when none is attached), or null when it is attached but couldn't be fetched this time (then nothing taken from it earlier is
 * undone). `withAudio(base, from)` = `base` with the enclosure fields (URL, type, size, duration) of `from`.
 */
export function mergeSources<E extends SourceEp>(known: KnownEp[], pub: E[], priv: E[] | null, withAudio: (base: E, from: E) => E): Merged<E>[] {
  const out = new Map<string, Merged<E>>(); // canonical guid → what to store
  const knownByGuid = new Map(known.map((k) => [k.guid, k]));
  const taken = new Set<string>(), pubTaken = new Set<string>();
  // A. Each private episode: its stored row (same guid, or a stored twin), its public twin now, and the identity to keep.
  for (const v of priv ?? []) {
    const stored = knownByGuid.get(v.guid) && !taken.has(v.guid) ? knownByGuid.get(v.guid)! : twin(v, known, taken);
    const pt = twin(v, pub, pubTaken);
    const id = stored?.guid ?? pt?.guid ?? v.guid;
    if (pt) pubTaken.add(pt.guid);
    taken.add(id);
    // Public metadata (titles without "(Ad-Free)", the public artwork…) with the private audio; private-only = as the private feed has it.
    out.set(id, { guid: id, ep: pt ? withAudio({ ...pt, guid: id }, v) : { ...v, guid: id }, fromPrivate: true });
  }
  // B. Public episodes that have no private twin this time.
  for (const e of pub) {
    if (pubTaken.has(e.guid)) continue;
    const k = knownByGuid.get(e.guid);
    // A stored private row this public episode belongs to (it was in the private feed first: early access).
    const row = k ?? twin(e, known.filter((x) => x.fromPrivate), taken) ?? null;
    if (row?.fromPrivate && priv === null) continue; // private feed unreachable now: keep the private audio stored earlier
    // Otherwise its private twin is gone (removed source, rolling premium window): public audio, same identity.
    const id = row?.guid ?? e.guid;
    if (out.has(id)) continue;
    taken.add(id);
    out.set(id, { guid: id, ep: { ...e, guid: id }, fromPrivate: false });
  }
  return [...out.values()];
}
