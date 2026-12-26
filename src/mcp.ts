import type { Db, Row } from "./db.ts";
import type { Chapter } from "./feed.ts";
import { stripTags } from "./feed.ts";
import type { Transcript } from "./transcript.ts";
import { cleanChapters, cleanTranscript, InvalidContent, type AutoContent } from "./autocontent.ts";

/**
 * 26.12.4: a Model Context Protocol server (Streamable HTTP, JSON replies only, no sessions) so a person's own AI agent can make
 * transcripts and chapters for episodes that have none and write them back. The server does no speech recognition or language-model
 * work itself. It is off unless MCP_ENABLED is set, takes only device tokens (never browser cookies) and only ever touches the
 * calling person's library. Publisher transcripts and chapters always win; what an agent submits is the fallback, marked "auto".
 *
 * Private and bootleg feed addresses are secrets, so no tool returns an episode's own audio address: audio is fetched through the
 * server's authenticated /api/v1/audio/:id with the same token.
 */
export const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export interface McpDeps {
  version: string;
  db: Db;
  auto: AutoContent;
  feeds: { chapters(id: number): Promise<Chapter[]>; transcript(id: number): Promise<(Transcript & { source: string; language: string | null }) | null> };
  queue(userId: number): Row[];
  episodeOf(userId: number, id: number): Row;
  /** Absolute (when PUBLIC_URL is known) address of the authenticated audio endpoint. */
  audioUrl(id: number): string;
  now?: () => number;
}

class ToolError extends Error {}
const tool = (m: string) => new ToolError(m);

const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const ID = { type: "integer", description: "Episode id from list_episodes" };

export const TOOLS = [
  { name: "list_episodes", description: "List episodes of the person's subscribed shows, newest first, with what each one already has (a publisher or generated transcript, publisher or generated chapters). Use missing to find work. scope: queue (the play queue), recent (last 7 days, the default) or dates (from/to, YYYY-MM-DD, UTC, inclusive). Private and bootleg-only episodes are not listed.",
    inputSchema: schema({ scope: { enum: ["queue", "recent", "dates"] }, from: { type: "string" }, to: { type: "string" },
      missing: { enum: ["either", "transcript", "chapters", "any"], description: "either (default): lacks a transcript or chapters; any: no filter" }, limit: { type: "integer", minimum: 1, maximum: 100 } }) },
  { name: "get_episode", description: "One episode: title, show, description, duration, whether it has a transcript and chapters (checks the publisher's chapters now), and how to download its audio (the server's audio address; send the same Authorization header you use for MCP; Range requests work).",
    inputSchema: schema({ episode_id: ID }, ["episode_id"]) },
  { name: "get_transcript", description: "Read an episode's transcript (the publisher's, else a generated one) as numbered lines, to base chapters on. Page with start_line and max_lines.",
    inputSchema: schema({ episode_id: ID, start_line: { type: "integer", minimum: 0 }, max_lines: { type: "integer", minimum: 1, maximum: 2000 } }, ["episode_id"]) },
  { name: "submit_transcript", description: "Save a generated transcript for an episode that has no publisher transcript. Send lines [{startMs?, endMs?, speaker?, text}] or text with format (vtt, srt, json, html, text; WebVTT is detected). Replaces your earlier one. Refused when the publisher has a transcript.",
    inputSchema: schema({ episode_id: ID, lines: { type: "array", items: schema({ startMs: { type: "integer" }, endMs: { type: "integer" }, speaker: { type: "string" }, text: { type: "string" } }, ["text"]) },
      text: { type: "string" }, format: { enum: ["vtt", "srt", "json", "html", "text"] }, language: { type: "string" }, model: { type: "string", description: "What made it, e.g. whisper-large-v3" } }, ["episode_id"]) },
  { name: "submit_chapters", description: "Save generated chapters for an episode that has none from the publisher (1-200, startMs ascending). Mark an advertisement with ad: true and a title like \"Ad: <sponsor>\" so apps can offer to skip it. Replaces your earlier ones. Refused when the publisher has chapters.",
    inputSchema: schema({ episode_id: ID, chapters: { type: "array", items: schema({ startMs: { type: "integer", minimum: 0 }, title: { type: "string" }, ad: { type: "boolean" } }, ["startMs", "title"]) }, model: { type: "string" } }, ["episode_id", "chapters"]) },
  { name: "clear_generated", description: "Delete the generated transcript and/or chapters for an episode (never touches the publisher's).",
    inputSchema: schema({ episode_id: ID, what: { enum: ["transcript", "chapters", "both"] } }, ["episode_id"]) },
];

const publisherTranscript = (e: Row) => !!e.transcripts && e.transcript_source !== "none";
const chapterState = (e: Row, autoHas: boolean): "publisher" | "auto" | "none" | "unchecked" =>
  ["json", "psc", "id3"].includes(e.chapters_source) ? "publisher" : autoHas ? "auto" : e.chapters_source === "none" ? "none" : "unchecked";
const day = (s: unknown, what: string): number => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s + "T00:00:00Z"))) throw tool(`${what} must be a date like 2026-12-17`);
  return Date.parse(s + "T00:00:00Z");
};
const modelName = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) || null : null);

export function createMcp(d: McpDeps) {
  const now = d.now ?? Date.now;
  const SEL = `SELECT e.id,e.title,e.pub_date,e.duration_ms,e.audio_url,e.transcripts,e.transcript_source,e.chapters_source, f.title podcast,
    ac.transcript IS NOT NULL auto_t, ac.chapters IS NOT NULL auto_c
    FROM episodes e JOIN feeds f ON f.id=e.feed_id LEFT JOIN auto_content ac ON ac.user_id=? AND ac.episode_id=e.id AND ac.audio_url=e.audio_url`;
  const brief = (r: Row) => ({
    id: r.id, title: r.title, show: r.podcast, published: r.pub_date ? new Date(r.pub_date).toISOString() : null, durationMs: r.duration_ms ?? null,
    transcript: publisherTranscript(r) ? "publisher" : r.auto_t ? "auto" : "none", chapters: chapterState(r, !!r.auto_c),
  });
  const own = (userId: number, v: unknown): Row => {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw tool("episode_id must be a positive integer");
    try { return d.episodeOf(userId, v); } catch { throw tool("No such episode in your library"); }
  };

  const tools: Record<string, (userId: number, a: any) => Promise<unknown>> = {
    async list_episodes(userId, a) {
      const scope = a.scope ?? "recent", missing = a.missing ?? "either", limit = Math.min(Math.max(Number(a.limit) || 25, 1), 100);
      if (!["queue", "recent", "dates"].includes(scope)) throw tool("scope must be queue, recent or dates");
      if (!["either", "transcript", "chapters", "any"].includes(missing)) throw tool("missing must be either, transcript, chapters or any");
      let rows: Row[];
      if (scope === "queue") {
        rows = d.queue(userId).flatMap((q) => { const r = d.db.get(`${SEL} WHERE f.key=? AND e.guid=?`, userId, q.feed_key, q.guid); return r ? [r] : []; });
      } else {
        const from = scope === "dates" ? day(a.from, "from") : now() - 7 * 86_400_000;
        const to = scope === "dates" ? day(a.to ?? a.from, "to") + 86_400_000 : now() + 86_400_000;
        if (to <= from) throw tool("to must not be before from");
        rows = d.db.all(`${SEL} JOIN subscriptions s ON s.feed_key=f.key AND s.user_id=? AND s.deleted=0 WHERE e.pub_date>=? AND e.pub_date<? ORDER BY e.pub_date DESC, e.id DESC`, userId, userId, from, to);
      }
      const out = rows.map(brief).filter((e) => missing === "any" || (missing === "transcript" ? e.transcript === "none"
        : missing === "chapters" ? ["none", "unchecked"].includes(e.chapters) : e.transcript === "none" || ["none", "unchecked"].includes(e.chapters)));
      return { episodes: out.slice(0, limit), matching: out.length, note: "chapters: unchecked means the publisher's chapters haven't been looked up yet; get_episode checks." };
    },

    async get_episode(userId, a) {
      const e = own(userId, a.episode_id);
      const publisherChapters = (await d.feeds.chapters(e.id)).length > 0;
      const row = d.db.get(`${SEL} WHERE e.id=?`, userId, e.id)!;
      const desc = d.db.get("SELECT description FROM episodes WHERE id=?", e.id)?.description as string | null;
      return { ...brief(row), chapters: publisherChapters ? "publisher" : chapterState({ chapters_source: "none" }, !!row.auto_c),
        description: desc ? stripTags(desc).slice(0, 3000) : null, mime: e.mime ?? null, sizeBytes: e.size ?? null,
        audio: { url: d.audioUrl(e.id), auth: "Authorization: Bearer <the device token used for MCP>", range: true } };
    },

    async get_transcript(userId, a) {
      const e = own(userId, a.episode_id);
      let t: (Transcript & { source: string; language: string | null }) | null = e.transcripts ? await d.feeds.transcript(e.id) : null;
      let source = "publisher";
      if (!t) {
        const x = d.auto.get(userId, e.id, e.audio_url)?.transcript;
        if (!x) throw tool("This episode has no transcript yet");
        t = { ...x, source: "auto", language: null }; source = "auto";
      }
      const start = Math.max(Number(a.start_line) || 0, 0), max = Math.min(Math.max(Number(a.max_lines) || 500, 1), 2000);
      return { source, timed: t.timed, totalLines: t.lines.length, startLine: start,
        lines: t.lines.slice(start, start + max).map((l, i) => ({ i: start + i, startMs: l.startMs, endMs: l.endMs, speaker: l.speaker, text: l.text })),
        next: start + max < t.lines.length ? start + max : null };
    },

    async submit_transcript(userId, a) {
      const e = own(userId, a.episode_id);
      if (publisherTranscript(e)) throw tool("The publisher provides a transcript for this episode; it always wins, so nothing was saved");
      const t = cleanTranscript(a);
      const language = typeof a.language === "string" ? a.language.replace(/[^A-Za-z0-9-]/g, "").slice(0, 16) || null : null;
      d.auto.setTranscript(userId, e.id, e.audio_url, t, modelName(a.model), language);
      return { saved: true, lines: t.lines.length, timed: t.timed };
    },

    async submit_chapters(userId, a) {
      const e = own(userId, a.episode_id);
      if ((await d.feeds.chapters(e.id)).length) throw tool("The publisher provides chapters for this episode; they always win, so nothing was saved");
      const chapters = cleanChapters(a.chapters);
      d.auto.setChapters(userId, e.id, e.audio_url, chapters, modelName(a.model));
      return { saved: true, chapters: chapters.length, ads: chapters.filter((c) => c.ad).length };
    },

    async clear_generated(userId, a) {
      const e = own(userId, a.episode_id);
      const what = a.what ?? "both";
      if (!["transcript", "chapters", "both"].includes(what)) throw tool("what must be transcript, chapters or both");
      d.auto.clear(userId, e.id, what);
      return { cleared: what };
    },
  };

  const reply = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  async function one(userId: number, m: any): Promise<unknown | null> {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") return fail(m?.id, -32600, "Invalid request");
    const isNotification = m.id === undefined || m.id === null;
    if (isNotification) return null; // notifications/initialized, cancelled, ...: nothing to answer
    switch (m.method) {
      case "initialize": {
        const asked = m.params?.protocolVersion;
        return reply(m.id, { protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "patchcast-server", version: d.version },
          instructions: "Make transcripts and chapters for the person's episodes that have none. list_episodes (missing: either) finds work; get_episode gives the audio address; " +
            "submit_transcript and submit_chapters save results (publisher content always wins). Mark ads with ad: true so apps can offer to skip them." });
      }
      case "ping": return reply(m.id, {});
      case "tools/list": return reply(m.id, { tools: TOOLS });
      case "tools/call": {
        const name = m.params?.name, fn = typeof name === "string" && Object.hasOwn(tools, name) ? tools[name] : null;
        if (!fn) return fail(m.id, -32602, `Unknown tool ${typeof name === "string" ? name.slice(0, 60) : ""}`);
        const args = m.params.arguments ?? {};
        if (typeof args !== "object" || Array.isArray(args)) return fail(m.id, -32602, "arguments must be an object");
        try {
          return reply(m.id, { content: [{ type: "text", text: JSON.stringify(await fn(userId, args)) }] });
        } catch (err: any) {
          if (err instanceof ToolError || err instanceof InvalidContent) return reply(m.id, { isError: true, content: [{ type: "text", text: err.message }] });
          throw err;
        }
      }
      default: return fail(m.id, -32601, "Method not found");
    }
  }

  /** The JSON body of one POST: a message or (older clients) a batch. Returns null when there is nothing to send back (202). */
  return async function handle(userId: number, body: unknown): Promise<unknown | null> {
    if (Array.isArray(body)) {
      if (!body.length || body.length > 20) return fail(null, -32600, "Invalid batch");
      const out = (await Promise.all(body.map((m) => one(userId, m)))).filter((x) => x !== null);
      return out.length ? out : null;
    }
    return one(userId, body);
  };
}
