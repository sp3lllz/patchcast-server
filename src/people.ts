import type { Person } from "./feed.ts";

/**
 * 0.11.4 item 1: a person's page = the shows in the user's OWN library that person is on (decided 1 Dec 2026: no Podcast
 * Index, no external service). Derived from the feeds (podcast:person), nothing is stored or synced.
 * Same rules and test cases in the apps: PatchcastCore `Feed/People.swift`, Android `feed/People.kt`.
 *
 * Matching (names alone are ambiguous):
 *  - both have a page (`href`) and it is the same page (scheme, `www.`, trailing slash, fragment and host case ignored) → same;
 *  - same name (case and spacing ignored) and the same picture, unless they have two different pages → same;
 *  - same name otherwise → "maybe" (listed separately as "may be the same person", never merged silently);
 *  - anything else → not this person.
 */
export type PeopleMatch = "same" | "maybe";
export interface PersonRef { name: string; role?: string; img?: string | null; href?: string | null }
export interface PeopleSource { podcastId: number; title: string; image: string | null; persons: PersonRef[]; episodePersons: PersonRef[][] }
export interface PersonShow { podcastId: number; title: string; image: string | null; match: PeopleMatch; roles: string[]; episodeCount: number; summary: string }

export const normName = (s: string) => s.toLowerCase().trim().split(/\s+/).filter(Boolean).join(" ");

export function normHref(s: string | null | undefined): string | null {
  let t = (s ?? "").trim();
  if (!t) return null;
  t = t.split("#")[0];
  if (/^https:\/\//i.test(t)) t = t.slice(8); else if (/^http:\/\//i.test(t)) t = t.slice(7);
  const slash = t.indexOf("/") < 0 ? t.length : t.indexOf("/");
  let host = t.slice(0, slash).toLowerCase();
  if (host.startsWith("www.")) host = host.slice(4);
  const out = host + t.slice(slash).replace(/\/+$/, "");
  return out || null;
}

export function matchPerson(a: PersonRef, b: PersonRef): PeopleMatch | null {
  const ha = normHref(a.href), hb = normHref(b.href);
  if (ha && ha === hb) return "same";
  const na = normName(a.name);
  if (!na || na !== normName(b.name)) return null;
  if (ha && hb) return "maybe";
  if (a.img && a.img === b.img) return "same";
  return "maybe";
}

const rank = (m: PeopleMatch | null) => (m === "same" ? 2 : m === "maybe" ? 1 : 0);
const better = (a: PeopleMatch | null, b: PeopleMatch | null) => (rank(b) > rank(a) ? b : a);
export const roleTitle = (r: string | undefined) => { const s = r || "host"; return s.charAt(0).toUpperCase() + s.slice(1); };

/** "Host", "Host, Guest", or for someone only on single episodes "In 3 episodes". */
export function summary(roles: string[], episodeCount: number): string {
  if (roles.length) return roles.join(", ");
  return episodeCount === 1 ? "In 1 episode" : episodeCount > 1 ? `In ${episodeCount} episodes` : "";
}

/** The shows a person is on: same first, then shows they host, then by title. `origin`: the show they were opened from (certainly theirs). */
export function personShows(person: PersonRef, library: PeopleSource[], origin?: number | null): PersonShow[] {
  const out: PersonShow[] = [];
  for (const s of library) {
    let best: PeopleMatch | null = null;
    const roles: string[] = [];
    for (const p of s.persons) {
      const m = matchPerson(person, p);
      if (!m) continue;
      best = better(best, m);
      const t = roleTitle(p.role);
      if (!roles.includes(t)) roles.push(t);
    }
    let count = 0;
    for (const list of s.episodePersons) {
      let m: PeopleMatch | null = null;
      for (const p of list) m = better(m, matchPerson(person, p));
      if (!m) continue;
      count++;
      best = better(best, m);
    }
    if (best && s.podcastId === origin) best = "same";
    if (best) out.push({ podcastId: s.podcastId, title: s.title, image: s.image, match: best, roles, episodeCount: count, summary: summary(roles, count) });
  }
  return out.sort((a, b) => rank(b.match) - rank(a.match) || Number(!a.roles.length) - Number(!b.roles.length) ||
    a.title.localeCompare(b.title, "en", { sensitivity: "base" }));
}

/**
 * Everyone on the shows in a library, one entry per person (same page, or same name + picture), most shows first: the
 * "people index" of the API. Name-only people with the same name are kept apart from ones with a page.
 */
export function peopleIndex(library: PeopleSource[]): { name: string; role: string; img: string | null; href: string | null; shows: number }[] {
  const by = new Map<string, { p: Person | PersonRef; shows: Set<number> }>();
  const keyOf = (p: PersonRef) => { const h = normHref(p.href); return h ? `h:${h}` : p.img ? `i:${normName(p.name)}|${p.img}` : `n:${normName(p.name)}`; };
  for (const s of library) {
    for (const p of [...s.persons, ...s.episodePersons.flat()]) {
      if (!normName(p.name)) continue;
      const k = keyOf(p);
      const e = by.get(k) ?? { p, shows: new Set<number>() };
      e.shows.add(s.podcastId);
      by.set(k, e);
    }
  }
  return [...by.values()].map((e) => ({ name: e.p.name, role: e.p.role || "host", img: e.p.img ?? null, href: e.p.href ?? null, shows: e.shows.size }))
    .sort((a, b) => b.shows - a.shows || a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
}
