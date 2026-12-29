/**
 * User settings that follow a person to every device (0.10.0). Each setting is one key with a JSON value and the time
 * it was changed; the newest change per key wins, like positions. Things that belong to one device (Wi-Fi only, battery,
 * notifications, storage, the device's name) are never sent here: the apps keep those to themselves.
 *
 * Known keys are checked so every client can rely on their shape. Other keys are accepted as small JSON values, so a newer
 * app can sync a setting this server doesn't know yet. `null` means "back to the default".
 */
import { SyncError } from "./sync.ts";

const bad = (m: string) => new SyncError(m);

type Check = (v: unknown) => unknown;
const int = (min: number, max: number): Check => (v) => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined);
const real = (min: number, max: number): Check => (v) => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.round(v * 100) / 100 : undefined);
const bool: Check = (v) => (typeof v === "boolean" ? v : undefined);
const oneOf = (...xs: string[]): Check => (v) => (typeof v === "string" && xs.includes(v) ? v : undefined);
const id: Check = (v) => (typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v) ? v : undefined);

/** The settings every Patchcast app understands. Documented in docs/SYNC_API.md → Settings. */
export const SETTINGS: Record<string, Check> = {
  defaultSpeed: real(0.5, 3),
  skipBackSec: int(5, 120),
  skipForwardSec: int(5, 300),
  autoQueueEnabled: bool,
  autoQueuePosition: oneOf("FRONT", "BACK"),
  // 26.12.5: what next/previous on headphones and car buttons do (phones; apps from 26.12.13).
  trackButtons: oneOf("CHAPTERS_THEN_SECONDS", "SECONDS", "EPISODES"),
  newEpisodeTimeoutDays: int(0, 365),
  autoDownloadEnabled: bool,
  retentionMode: oneOf("KEEP_ALL", "KEEP_LATEST", "DELETE_PLAYED"),
  retentionKeep: int(1, 100),
  themeMode: oneOf("SYSTEM", "LIGHT", "DARK"),
  dynamicColor: bool,
  // Feature 2: when Up Next runs out, keep playing random episodes from subscribed podcasts.
  shuffleWhenQueueEnds: bool,
  // Feature 5: playing an episode that isn't downloaded also downloads it in the apps (browsers just stream).
  downloadWhileStreaming: bool,
  // 0.12: appearance ids, opaque here. Each app applies only the ids it knows (Apple accent colours, app icons shared by id
  // across platforms) and keeps its own choice for anything else; Android carries accentColor without using it.
  accentColor: id,
  appIcon: id,
  // 0.13.0 Smart Speed / Voice Boost defaults (each show can override them in its own settings).
  trimSilence: bool,
  voiceBoost: bool,
  // 26.12.2: shaking the phone adds 5 minutes to a sleep timer that is about to stop playback or just did (phone apps).
  shakeToExtendSleep: bool,
  // 26.12.4: the server adds new episodes to Up Next (and expires old ones) while no app is open. On unless set to false.
  serverAutoQueue: bool,
};

/** 0.13.0 playlists: one setting per playlist, `playlist.<id>`, so two devices editing different playlists never clash. */
const PLAYLIST_KEY = /^playlist\.[A-Za-z0-9_-]{1,55}$/;
export const PLAYLIST_SORTS = ["newest", "oldest", "shortest", "longest"];
const optInt = (v: unknown, min: number, max: number) => v === undefined || v === null || (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max);
/** A playlist's shape (docs/SYNC_API.md → Playlists). Unknown fields are kept for newer apps. undefined = invalid. */
export function cleanPlaylist(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const p = v as Record<string, unknown>;
  if (typeof p.name !== "string" || !p.name.trim() || p.name.length > 80) return undefined;
  if (p.sort !== undefined && !(typeof p.sort === "string" && PLAYLIST_SORTS.includes(p.sort))) return undefined;
  if (p.autoQueue !== undefined && typeof p.autoQueue !== "boolean") return undefined;
  const r = p.rules;
  if (r !== undefined) {
    if (!r || typeof r !== "object" || Array.isArray(r)) return undefined;
    const x = r as Record<string, unknown>;
    for (const k of ["unplayedOnly", "downloadedOnly"]) if (x[k] !== undefined && typeof x[k] !== "boolean") return undefined;
    if (x.podcasts !== undefined && !(Array.isArray(x.podcasts) && x.podcasts.length <= 200 && x.podcasts.every((u) => typeof u === "string" && u.length <= 2048))) return undefined;
    if (!optInt(x.minMinutes, 0, 1440) || !optInt(x.maxMinutes, 0, 1440) || !optInt(x.maxAgeDays, 0, 3650)) return undefined;
    if (x.medium !== undefined && x.medium !== null && x.medium !== "audio" && x.medium !== "video") return undefined;
  }
  return p;
}

const KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
export const MAX_SETTINGS_PER_USER = 500;
const MAX_VALUE = 4096;

/** Validated value for a key (null = reset). Throws a 400 for a wrong key or value. */
export function cleanSetting(key: unknown, value: unknown): { key: string; json: string | null } {
  if (typeof key !== "string" || !KEY.test(key)) throw bad("setting key must be 1-64 letters, digits, '.', '_' or '-', starting with a letter");
  if (value === null || value === undefined) return { key, json: null };
  const check = SETTINGS[key] ?? (PLAYLIST_KEY.test(key) ? cleanPlaylist : undefined);
  if (check) {
    const v = check(value);
    if (v === undefined) throw bad(`invalid value for setting ${key}`);
    const json = JSON.stringify(v);
    if (json.length > MAX_VALUE) throw bad(`setting ${key} is too large (max ${MAX_VALUE} bytes of JSON)`);
    return { key, json };
  }
  const json = JSON.stringify(value);
  if (json === undefined || json.length > MAX_VALUE) throw bad(`setting ${key} is too large (max ${MAX_VALUE} bytes of JSON)`);
  return { key, json };
}
