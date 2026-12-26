import type { Db } from "./db.ts";
import { normalizeChapters, type Chapter } from "./feed.ts";
import { MAX_LINES, parseTranscript, type Transcript, type TranscriptLine } from "./transcript.ts";

/**
 * 26.12.4: transcripts and chapters made by the person's own agent (over MCP, see mcp.ts) for episodes whose publisher gave none.
 * Kept per person and per episode (so nobody's agent can write into another person's library), and only valid for the audio file
 * they were made from: when the feed points at a different file the stored result is ignored. Publisher chapters and transcripts
 * always win; this is only ever the fallback, and the API marks it as `source: "auto"`.
 *
 * The table is created here and not in db.ts's migration list on purpose: it is new, nothing older reads it, and the migration
 * tests pin the schema version of older databases.
 */
export type AutoChapter = Chapter & { auto: true; ad?: true };

export const MAX_CHAPTERS = 200;
export const MAX_AUTO_EPISODES = 5000;
const MAX_TEXT_BYTES = 8 * 1024 * 1024, MAX_LINE_CHARS = 4000, MAX_TITLE = 120;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

export class InvalidContent extends Error {}
const bad = (m: string) => new InvalidContent(m);
const text = (s: unknown, max: number) => (typeof s === "string" ? s.replace(CONTROL, "").replace(/\s+/g, " ").trim().slice(0, max) : "");
const ms = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 3e10) throw bad(`${what} must be a whole number of milliseconds (0 or more)`);
  return v;
};

/** Chapters from an agent: a list of {startMs, title, ad?}. Sorted, de-duplicated by start, 1–200 of them. */
export function cleanChapters(raw: unknown): AutoChapter[] {
  if (!Array.isArray(raw) || !raw.length) throw bad("chapters must be a non-empty list of {startMs, title}");
  if (raw.length > MAX_CHAPTERS) throw bad(`at most ${MAX_CHAPTERS} chapters`);
  const list = raw.map((c, i): Chapter & { ad?: boolean } => {
    if (!c || typeof c !== "object") throw bad(`chapter ${i + 1} must be an object`);
    return { startMs: ms((c as any).startMs, `chapter ${i + 1} startMs`), title: text((c as any).title, MAX_TITLE), ...((c as any).ad === true ? { ad: true } : {}) };
  });
  return normalizeChapters(list).map((c) => ({ ...c, auto: true as const, ...((c as any).ad ? { ad: true as const } : {}) }));
}

/** A transcript from an agent: `lines` (with or without times) or `text` in WebVTT, SRT, JSON, HTML or plain text. */
export function cleanTranscript(args: { lines?: unknown; text?: unknown; format?: unknown }): Transcript {
  if (args.lines !== undefined && args.text !== undefined) throw bad("send either lines or text, not both");
  if (typeof args.text === "string") {
    if (Buffer.byteLength(args.text) > MAX_TEXT_BYTES) throw bad("text is too large (8 MB at most)");
    const kind = args.format === undefined ? null : ["vtt", "srt", "json", "html", "text"].includes(args.format as string) ? (args.format as any) : undefined;
    if (kind === undefined) throw bad("format must be vtt, srt, json, html or text");
    const t = parseTranscript(args.text, kind ?? (/^\s*WEBVTT/.test(args.text) ? "vtt" : "text"));
    if (!t.lines.length) throw bad("no transcript lines could be read from the text");
    return { timed: t.timed, lines: t.lines.map((l) => ({ ...l, text: text(l.text, MAX_LINE_CHARS) })).filter((l) => l.text) };
  }
  if (!Array.isArray(args.lines) || !args.lines.length) throw bad("send lines (a non-empty list) or text");
  if (args.lines.length > MAX_LINES) throw bad(`at most ${MAX_LINES} lines`);
  const lines: TranscriptLine[] = [];
  args.lines.forEach((l: any, i: number) => {
    if (!l || typeof l !== "object") throw bad(`line ${i + 1} must be an object`);
    const t = text(l.text, MAX_LINE_CHARS);
    if (!t) return;
    const startMs = l.startMs == null ? null : ms(l.startMs, `line ${i + 1} startMs`);
    const endMs = l.endMs == null ? null : ms(l.endMs, `line ${i + 1} endMs`);
    const sp = text(l.speaker, 60);
    lines.push({ startMs, endMs, speaker: sp || null, text: t });
  });
  if (!lines.length) throw bad("every line was empty");
  const timed = lines.every((l) => l.startMs != null);
  if (timed) lines.sort((a, b) => a.startMs! - b.startMs!);
  return { timed, lines };
}

export interface AutoRow { chapters: AutoChapter[] | null; chaptersModel: string | null; chaptersAt: number | null; transcript: Transcript | null; transcriptModel: string | null; transcriptLanguage: string | null; transcriptAt: number | null }

export class AutoContent {
  private db: Db;
  private now: () => number;
  constructor(db: Db, now: () => number = Date.now) {
    this.db = db; this.now = now;
    db.raw.exec(`CREATE TABLE IF NOT EXISTS auto_content (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
      audio_url TEXT NOT NULL, chapters TEXT, chapters_model TEXT, chapters_at INTEGER,
      transcript TEXT, transcript_model TEXT, transcript_language TEXT, transcript_at INTEGER,
      PRIMARY KEY (user_id, episode_id))`);
  }

  get(userId: number, episodeId: number, audioUrl: string): AutoRow | null {
    const r = this.db.get("SELECT * FROM auto_content WHERE user_id=? AND episode_id=? AND audio_url=?", userId, episodeId, audioUrl);
    if (!r) return null;
    return { chapters: r.chapters ? JSON.parse(r.chapters) : null, chaptersModel: r.chapters_model, chaptersAt: r.chapters_at,
      transcript: r.transcript ? JSON.parse(r.transcript) : null, transcriptModel: r.transcript_model, transcriptLanguage: r.transcript_language, transcriptAt: r.transcript_at };
  }
  hasTranscript(userId: number, episodeId: number, audioUrl: string) { return !!this.get(userId, episodeId, audioUrl)?.transcript; }

  private prepare(userId: number, episodeId: number, audioUrl: string) {
    const cur = this.db.get("SELECT audio_url FROM auto_content WHERE user_id=? AND episode_id=?", userId, episodeId);
    if (!cur && (this.db.get("SELECT COUNT(*) n FROM auto_content WHERE user_id=?", userId)!.n as number) >= MAX_AUTO_EPISODES)
      throw bad(`this account already holds generated content for ${MAX_AUTO_EPISODES} episodes; clear some first`);
    if (cur && cur.audio_url !== audioUrl) this.db.run("DELETE FROM auto_content WHERE user_id=? AND episode_id=?", userId, episodeId); // made from another file
    this.db.run("INSERT OR IGNORE INTO auto_content(user_id,episode_id,audio_url) VALUES(?,?,?)", userId, episodeId, audioUrl);
  }
  setChapters(userId: number, episodeId: number, audioUrl: string, chapters: AutoChapter[], model: string | null) {
    this.db.tx(() => {
      this.prepare(userId, episodeId, audioUrl);
      this.db.run("UPDATE auto_content SET chapters=?, chapters_model=?, chapters_at=? WHERE user_id=? AND episode_id=?", JSON.stringify(chapters), model, this.now(), userId, episodeId);
    });
  }
  setTranscript(userId: number, episodeId: number, audioUrl: string, t: Transcript, model: string | null, language: string | null) {
    this.db.tx(() => {
      this.prepare(userId, episodeId, audioUrl);
      this.db.run("UPDATE auto_content SET transcript=?, transcript_model=?, transcript_language=?, transcript_at=? WHERE user_id=? AND episode_id=?",
        JSON.stringify(t), model, language, this.now(), userId, episodeId);
    });
  }
  clear(userId: number, episodeId: number, what: "chapters" | "transcript" | "both") {
    if (what === "both") this.db.run("DELETE FROM auto_content WHERE user_id=? AND episode_id=?", userId, episodeId);
    else if (what === "chapters") this.db.run("UPDATE auto_content SET chapters=NULL, chapters_model=NULL, chapters_at=NULL WHERE user_id=? AND episode_id=?", userId, episodeId);
    else this.db.run("UPDATE auto_content SET transcript=NULL, transcript_model=NULL, transcript_language=NULL, transcript_at=NULL WHERE user_id=? AND episode_id=?", userId, episodeId);
  }
}
