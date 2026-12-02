import { twin, type KnownEp, type Merged, type SourceEp } from "./privatefeed.ts";

/**
 * 0.11.4: a show's bootleg feed — the unedited recording some shows publish for members hours before the edited episode
 * (decided 1 Dec 2026). Same rules and test cases in the apps: PatchcastCore `Feed/Bootleg.swift`, Android `feed/Bootleg.kt`.
 *
 * Precedence per episode (one row; its audio comes from the highest source that has it): paid > public > bootleg. The bootleg is
 * layered under the paid/public merge (`mergeSources`): a bootleg episode with a twin there adds nothing; one without (the edited
 * episode isn't out yet) is listed on its own, marked bootleg. Twins as in privatefeed.ts; identities never move.
 *
 * Per-show settings (synced like `privateFeed`): `bootlegFeed` (the address, a secret: never logged, never sent to browsers) and
 * `bootlegMode`: "monitor" (default: listed and announced, never auto-queued/downloaded by the apps) or "listen" (normal auto rules).
 * Positions never carry between cuts: the apps reset a part-way position when the edited episode replaces a bootleg.
 */
export type BootlegMode = "monitor" | "listen";
export const bootlegMode = (v: unknown): BootlegMode => (v === "listen" ? "listen" : "monitor");
/** Bootleg-only episodes older than this are not brought in (a feed of 768 unedited recordings must not all appear). */
export const BOOTLEG_WINDOW = 14 * 86_400_000;
export const REPLACED_NOTE = "Replaced by the edited version; your place in the bootleg was reset.";

/** The paid/public episodes, with the identity of a stored bootleg row they are the edited version of. Run before mergeSources. */
export function adoptIdentities<E extends SourceEp>(list: E[], known: KnownEp[]): E[] {
  const boot = known.filter((k) => k.fromBootleg);
  if (!boot.length) return list;
  const knownGuids = new Set(known.map((k) => k.guid)), taken = new Set<string>();
  return list.map((e) => {
    if (knownGuids.has(e.guid)) { taken.add(e.guid); return e; }
    const t = twin(e, boot, taken);
    if (!t) return e;
    taken.add(t.guid);
    return { ...e, guid: t.guid };
  });
}

/** The bootleg episodes that need a row of their own: no twin in the paid/public result. */
export function layerBootleg<E extends SourceEp>(merged: Merged<E>[], boot: E[], known: KnownEp[], now = Date.now()): E[] {
  const higher = merged.map((m) => m.ep);
  const knownByGuid = new Map(known.map((k) => [k.guid, k]));
  const taken = new Set(merged.map((m) => m.guid)), higherTaken = new Set<string>(), out: E[] = [];
  const bootKnown = known.filter((k) => k.fromBootleg);
  for (const b of boot) {
    const t = twin(b, higher, higherTaken);
    if (t) { higherTaken.add(t.guid); continue; }
    const k = knownByGuid.get(b.guid);
    const stored = (k && !taken.has(k.guid) ? k : null) ?? twin(b, bootKnown, taken);
    if (!stored && (b.pubDate ?? 0) < now - BOOTLEG_WINDOW) continue;
    const id = stored?.guid ?? b.guid;
    if (taken.has(id)) continue;
    taken.add(id);
    out.push({ ...b, guid: id });
  }
  return out;
}

/** Stored bootleg rows that now take their audio from the edited (public or paid) episode. */
export const replacedBootlegs = (known: KnownEp[], higher: Set<string>) => new Set(known.filter((k) => k.fromBootleg && higher.has(k.guid)).map((k) => k.guid));

/** Part-way → reset to 0 with a note; finished or not started → unchanged. */
export const resetsPosition = (played: boolean, positionMs: number) => !played && positionMs > 0;
