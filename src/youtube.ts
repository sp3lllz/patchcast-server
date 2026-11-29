import { decodeEntities, parseDate } from "./feed.ts";

/**
 * v0.11.0 F1 "Watch on YouTube" (see the app repo's
 * docs/PROGRESS-0.11.0.md). Decided by Patch: a plain link that opens YouTube, no embedded player, no stream extraction,
 * no API key: a channel's public RSS (https://www.youtube.com/feeds/videos.xml?channel_id=UC…) is matched to episodes by
 * title and date. The apps will port these rules (as with transcripts) so matching also works without a server.
 */
export interface YouTubeVideo { id: string; title: string; published: number | null }

const CHANNEL_ID = /^UC[\w-]{22}$/;

/** A channel id from what a person pastes or a feed declares: the id itself, a /channel/UC… URL, or the channel's RSS URL. */
export function channelId(input: string | null | undefined): string | null {
  const s = (input ?? "").trim();
  if (CHANNEL_ID.test(s)) return s;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return null;
  const q = u.searchParams.get("channel_id");
  if (q && CHANNEL_ID.test(q)) return q;
  const m = /^\/channel\/(UC[\w-]{22})(\/|$)/.exec(u.pathname);
  return m ? m[1] : null; // @handles need a page fetch to resolve: not supported (ask for the channel URL instead)
}

export const channelFeedUrl = (id: string) => `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;
export const watchUrl = (videoId: string) => `https://www.youtube.com/watch?v=${videoId}`;

/** The channel RSS (Atom): <entry><yt:videoId>…</yt:videoId><title>…</title><published>…</published></entry>. */
export function parseYouTubeFeed(xml: string): YouTubeVideo[] {
  const out: YouTubeVideo[] = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const id = /<yt:videoId>([\w-]{11})<\/yt:videoId>/.exec(e)?.[1];
    const title = /<title>([\s\S]*?)<\/title>/.exec(e)?.[1];
    if (!id || !title) continue;
    const pub = /<published>([^<]+)<\/published>/.exec(e)?.[1]?.trim();
    const at = pub ? Date.parse(pub) : NaN; // ISO 8601 with offset (YouTube); the feed parser's parseDate is for RSS dates
    out.push({ id, title: decodeEntities(title).trim(), published: Number.isFinite(at) ? at : parseDate(pub) });
  }
  return out;
}

/** Lower case words without punctuation, episode-number prefixes ("#12", "Ep. 12 -", "12:") and filler words. */
export function titleWords(t: string): Set<string> {
  const s = t.toLowerCase()
    .replace(/^\s*(?:#\s*\d+|(?:ep(?:isode)?\.?|no\.?)\s*\d+|\d+)\s*[:.\-–—|]\s*/i, "")
    .replace(/\((?:official )?(?:video|audio|full episode|podcast)\)|\[(?:video|audio|full episode|podcast)\]/g, " ")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ");
  return new Set(s.split(" ").filter((w) => w.length > 1 && !STOP.has(w)));
}
const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "with", "for", "is", "it", "at", "by", "from", "ft", "feat"]);

export function similarity(a: string, b: string): number {
  const x = titleWords(a), y = titleWords(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both); // Jaccard
}

const DAY = 86_400_000;
/**
 * The video for an episode: published from 2 days before to 7 days after the episode, title similarity ≥ 0.6; the best
 * similarity wins, then the closest date. Without an episode date only an exact title match (similarity 1) counts.
 */
export function matchVideo(episode: { title: string; pubDate: number | null }, videos: YouTubeVideo[]): YouTubeVideo | null {
  let best: { v: YouTubeVideo; sim: number; gap: number } | null = null;
  for (const v of videos) {
    const sim = similarity(episode.title, v.title);
    let gap = 0;
    if (episode.pubDate != null && v.published != null) {
      gap = v.published - episode.pubDate;
      if (gap < -2 * DAY || gap > 7 * DAY) continue;
    } else if (sim < 1) continue;
    if (sim < 0.6) continue;
    if (!best || sim > best.sim || (sim === best.sim && Math.abs(gap) < Math.abs(best.gap))) best = { v, sim, gap };
  }
  return best?.v ?? null;
}

const VIDEO_ID = /^[\w-]{11}$/;
const YT_HOST = /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i;

/**
 * A video id from a YouTube link: youtube.com/watch?v=…, youtu.be/…, /shorts/…, /live/…, /embed/… (m. and music. too).
 * `bareId` also accepts the 11-character id on its own (only for what a person types, never for feed data).
 */
export function videoId(input: string | null | undefined, bareId = false): string | null {
  const s = (input ?? "").trim();
  if (bareId && VIDEO_ID.test(s)) return s;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (/^youtu\.be$/i.test(u.hostname)) { const id = u.pathname.split("/")[1] ?? ""; return VIDEO_ID.test(id) ? id : null; }
  if (!YT_HOST.test(u.hostname)) return null;
  const v = u.searchParams.get("v");
  if (u.pathname === "/watch" && v && VIDEO_ID.test(v)) return v;
  const m = /^\/(?:shorts|live|embed|v)\/([\w-]{11})(\/|$)/.exec(u.pathname);
  return m ? m[1] : null;
}

export const isYouTubeUrl = (url: string) => { try { const h = new URL(url).hostname; return YT_HOST.test(h) || /^youtu\.be$/i.test(h); } catch { return false; } };

/** The publisher's own link to the episode's video: a podcast:alternateEnclosure source or the item <link> on YouTube. */
export function declaredVideo(e: { link?: string | null; alternates?: { url: string }[] | null }): string | null {
  for (const a of e.alternates ?? []) { const id = videoId(a.url); if (id) return id; }
  return videoId(e.link);
}

/**
 * The channel to match against. Per-show setting `youtubeChannel`: a channel id = use it, "" = never look, null/absent = automatic
 * (the channel the feed's own <link> points to, if it is a YouTube channel).
 */
export function showChannel(setting: unknown, feedLink: string | null | undefined): { id: string; source: "setting" | "feed" } | null {
  if (setting === "") return null;
  const own = typeof setting === "string" ? channelId(setting) : null;
  if (own) return { id: own, source: "setting" };
  const f = channelId(feedLink);
  return f ? { id: f, source: "feed" } : null;
}

export interface YouTubeLink { videoId: string; url: string; source: "manual" | "feed" | "channel" }
/**
 * The video for an episode, in order: the person's own choice (per-show setting `youtubeVideos[guid]`: a video id, or "" = never),
 * the publisher's declared video, then a match in the channel's latest videos (the channel RSS only lists the newest 15).
 */
export function resolveYouTube(o: {
  manual: unknown; declared: string | null; videos: YouTubeVideo[] | null; episode: { title: string; pubDate: number | null };
}): YouTubeLink | null {
  const out = (id: string, source: YouTubeLink["source"]): YouTubeLink => ({ videoId: id, url: watchUrl(id), source });
  if (o.manual === "") return null;
  if (typeof o.manual === "string" && VIDEO_ID.test(o.manual)) return out(o.manual, "manual");
  if (o.declared) return out(o.declared, "feed");
  const m = o.videos ? matchVideo(o.episode, o.videos) : null;
  return m ? out(m.id, "channel") : null;
}

/** Cleans the two per-show YouTube settings (shared with sync's cleanSettings). Invalid values are dropped. */
export const MAX_YOUTUBE_LINKS = 200;
export function cleanYouTubeSettings(s: Record<string, unknown>, out: Record<string, unknown>) {
  if (s.youtubeChannel === null || s.youtubeChannel === "") out.youtubeChannel = s.youtubeChannel;
  else if (typeof s.youtubeChannel === "string") { const id = channelId(s.youtubeChannel); if (id) out.youtubeChannel = id; }
  if (s.youtubeVideos && typeof s.youtubeVideos === "object" && !Array.isArray(s.youtubeVideos)) {
    const m: Record<string, string> = {};
    for (const [guid, v] of Object.entries(s.youtubeVideos as Record<string, unknown>)) {
      if (Object.keys(m).length >= MAX_YOUTUBE_LINKS) break;
      if (!guid || guid.length > 1000 || typeof v !== "string") continue;
      const id = v === "" ? "" : videoId(v, true);
      if (id !== null) m[guid] = id;
    }
    out.youtubeVideos = m;
  }
}
