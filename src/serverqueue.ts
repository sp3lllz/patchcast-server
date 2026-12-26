import type { Db, Row } from "./db.ts";
import { titleFilterHides, type SyncStore } from "./sync.ts";

/**
 * 26.12.4: the server adds new episodes to a person's Up Next itself, so a phone nobody has opened for a while still has a sensible
 * queue (and doesn't catch up with a flood when it is opened), and takes unplayed automatic ones out again after the new-episode
 * timeout. It follows the same rules as the apps' AutoQueue / NewEpisodesPlaylist / NewEpisodeTimeout (PatchcastCore `Logic/Policies.swift`,
 * Android `Policies.kt`) and is on by default; a person switches it off with the synced setting `serverAutoQueue`, an operator with
 * SERVER_AUTO_QUEUE=false.
 *
 * What it leaves alone, on purpose:
 * - a feed's first fetch (its back catalogue isn't new), refreshes that find more than 10 new episodes at once (a feed that renumbered
 *   everything), episodes older than 14 days or more than a day in the future;
 * - shows with a private or bootleg feed (the apps merge those; only they know the paid/edited version);
 * - shows with a weekday filter (`autoQueueDays`): the server doesn't know the person's time zone, so the apps decide those;
 * - anything already in the queue, in the person's queue history (so what they removed is never added again) or already played.
 * Downloads stay on the devices.
 */
export const RECENT_MS = 14 * 86_400_000;
export const MAX_NEW_AT_ONCE = 10;
export const MAX_QUEUE = 1000;
const DAY = 86_400_000;

const rowId = (r: Row) => `${r.feed_key}\n${r.guid}`;

export class ServerQueue {
  private db: Db;
  private sync: SyncStore;
  private enabled: boolean;
  private now: () => number;
  constructor(db: Db, sync: SyncStore, enabled: boolean, now: () => number = Date.now) { this.db = db; this.sync = sync; this.enabled = enabled; this.now = now; }

  private pref<T>(userId: number, key: string, def: T): T {
    const r = this.db.get("SELECT value FROM user_settings WHERE user_id=? AND key=?", userId, key);
    if (!r || r.value == null) return def;
    try { const v = JSON.parse(r.value); return v === null || v === undefined ? def : v; } catch { return def; }
  }
  /** Whether the server looks after this person's queue. */
  active(userId: number): boolean { return this.enabled && this.pref<boolean>(userId, "serverAutoQueue", true) !== false; }

  /** Episodes of `feedKey` that a refresh just found: queued for everyone who follows the show and wants them. Returns how many were queued in total. */
  onNewEpisodes(feedKey: string, episodeIds: number[]): number {
    if (!this.enabled || !episodeIds.length || episodeIds.length > MAX_NEW_AT_ONCE) return 0;
    const now = this.now();
    const eps = this.db.all(`SELECT id, guid, title, audio_url, pub_date, first_seen FROM episodes WHERE id IN (${episodeIds.map(() => "?").join(",")}) ORDER BY id`, ...episodeIds);
    let queued = 0;
    for (const sub of this.db.all("SELECT user_id, feed_url, title, settings FROM subscriptions WHERE feed_key=? AND deleted=0", feedKey)) {
      const userId = sub.user_id as number;
      if (!this.active(userId)) continue;
      const set = JSON.parse(sub.settings || "{}");
      if (set.privateFeed || set.bootlegFeed || (Array.isArray(set.autoQueueDays) && set.autoQueueDays.length)) continue;
      const wanted = set.autoQueue ?? (set.exclude ? false : null) ?? this.pref<boolean>(userId, "autoQueueEnabled", true);
      if (wanted === false) continue;
      const fresh = eps.filter((e) => {
        const pub = e.pub_date ?? e.first_seen;
        if (pub < now - RECENT_MS || pub > now + DAY) return false;
        if (typeof set.startFrom === "number" && pub < set.startFrom) return false;
        if (titleFilterHides(e.title ?? "", set.titleInclude, set.titleExclude)) return false;
        // Ever queued (even if removed since) or played: never again.
        if (this.db.get("SELECT 1 FROM queue_items WHERE user_id=? AND feed_key=? AND guid=?", userId, feedKey, e.guid)) return false;
        if (this.db.get("SELECT 1 FROM episode_state WHERE user_id=? AND feed_key=? AND guid=? AND played=1", userId, feedKey, e.guid)) return false;
        return true;
      });
      if (!fresh.length) continue;
      const position = this.pref<string>(userId, "autoQueuePosition", "BACK");
      const added = new Set<string>();
      const changed = this.sync.changeQueue(userId, (cur) => {
        if (cur.length + fresh.length > MAX_QUEUE) return null;
        const rows = fresh.map((e) => ({ feed_key: feedKey, guid: e.guid, feed_url: sub.feed_url, enclosure_url: e.audio_url, title: e.title, auto: 1, added_at: now, _pub: e.pub_date }));
        rows.forEach((r) => added.add(rowId(r)));
        return this.arrange([...cur, ...rows], userId, position === "FRONT" ? "FRONT" : "BACK");
      });
      if (changed) queued += added.size;
    }
    return queued;
  }

  /** Manual items keep their order; automatic ones are sorted by the show's priority, then newest first; front or back as the person chose. */
  private arrange(rows: Row[], userId: number, position: "FRONT" | "BACK"): Row[] {
    const priority = new Map<string, number>();
    for (const s of this.db.all("SELECT feed_key, settings FROM subscriptions WHERE user_id=?", userId)) {
      const p = JSON.parse(s.settings || "{}").priority;
      priority.set(s.feed_key, typeof p === "number" ? p : 1_000_000);
    }
    const pub = (r: Row): number => r._pub ?? this.db.get("SELECT e.pub_date FROM episodes e JOIN feeds f ON f.id=e.feed_id WHERE f.key=? AND e.guid=?", r.feed_key, r.guid)?.pub_date ?? r.added_at;
    const manual = rows.filter((r) => !r.auto);
    const auto = rows.filter((r) => r.auto).map((r, i) => ({ r, i, rank: priority.get(r.feed_key) ?? 1_000_000, pub: pub(r) }))
      .sort((a, b) => a.rank - b.rank || b.pub - a.pub || a.i - b.i).map((x) => x.r);
    return (position === "FRONT" ? [...auto, ...manual] : [...manual, ...auto]).map(({ _pub, ...r }) => r);
  }

  /** Automatic items nobody started within the show's (or the person's) new-episode timeout come out of Up Next; not marked played. */
  expire(userId: number): number {
    if (!this.active(userId)) return 0;
    const now = this.now(), global = this.pref<number>(userId, "newEpisodeTimeoutDays", 14);
    const over = new Map<string, number | null>();
    for (const s of this.db.all("SELECT feed_key, settings FROM subscriptions WHERE user_id=?", userId)) {
      const v = JSON.parse(s.settings || "{}").newTimeoutDays;
      over.set(s.feed_key, typeof v === "number" ? v : null);
    }
    let gone = 0;
    this.sync.changeQueue(userId, (cur) => {
      const drop = new Set(cur.filter((q) => {
        if (!q.auto) return false;
        const days = over.get(q.feed_key) ?? global;
        if (!(days > 0)) return false;
        const st = this.db.get("SELECT played, position_ms, last_played_at FROM episode_state WHERE user_id=? AND feed_key=? AND guid=?", userId, q.feed_key, q.guid);
        if (st && (st.played || st.position_ms > 0 || st.last_played_at)) return false;
        const since = this.db.get("SELECT e.pub_date FROM episodes e JOIN feeds f ON f.id=e.feed_id WHERE f.key=? AND e.guid=?", q.feed_key, q.guid)?.pub_date ?? q.added_at;
        return now - since > days * DAY;
      }).map(rowId));
      if (!drop.size) return null;
      gone = drop.size;
      return cur.filter((q) => !drop.has(rowId(q)));
    });
    return gone;
  }

  /** Every person whose queue the server looks after. */
  expireAll(): number {
    let n = 0;
    for (const u of this.db.all("SELECT DISTINCT user_id FROM queue_items WHERE deleted=0 AND auto=1")) n += this.expire(u.user_id);
    return n;
  }
}
