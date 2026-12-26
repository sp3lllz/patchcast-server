import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import sanitizeHtml from "sanitize-html";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize, extname, sep } from "node:path";
import type { Config } from "./config.ts";
import { Db, type Row } from "./db.ts";
import { Auth, AuthError, RateLimiter, SESSION_MS, safeEqual, type Principal } from "./auth.ts";
import { Events } from "./events.ts";
import { Feeds } from "./feeds.ts";
import { playlistsFrom, selectPlaylist } from "./playlists.ts";
import { SyncStore, SyncError, cleanSettings, titleFilterHides, settingOut, stateOut, subOut, pickShuffle, MAX_BOOKMARK_NOTE, type EpisodeChange } from "./sync.ts";
import { randomUUID } from "node:crypto";
import { AutoContent } from "./autocontent.ts";
import { createMcp } from "./mcp.ts";
import { ServerQueue } from "./serverqueue.ts";
import { MAX_HITS, matches as searchMatches, notesSnippet, ordered as orderHits, term as searchTerm, transcriptHits, type Hit } from "./librarysearch.ts";
import { FetchError, Semaphore, safeFetch, safeOpen, USER_AGENT } from "./net.ts";
import { FeedParseError, httpUrl, pickVideo, stripTags, type Alternate, type Chapter } from "./feed.ts";
import { declaredVideo, resolveYouTube, showChannel, videoId } from "./youtube.ts";
import { bootlegFeedOut, cleanPrivateFeed, dropOrphanPrivateFeeds, mergeSources, privateFeedOut, privateKey, settingsForBrowser, type KnownEp } from "./privatefeed.ts";
import { adoptIdentities, layerBootleg } from "./bootleg.ts";
import { feedKey, normalizeFeedUrl, uniqueFeeds } from "./urls.ts";
import { Accounts } from "./accounts.ts";
import { OidcClient } from "./oidc.ts";
import { oidcRoutes } from "./oidc-routes.ts";
import { Pairings, formatUserCode } from "./pairing.ts";
import { parseOpml, writeOpml } from "./opml.ts";
import { peopleIndex, personShows, type PeopleSource, type PersonRef } from "./people.ts";

const COOKIE = "patchcast_session";
type Req = FastifyRequest & { principal?: Principal };

export interface AppOptions { config: Config; db?: Db; webDir?: string; now?: () => number; logger?: any; /** Where the default logger writes (tests). */ logStream?: NodeJS.WritableStream }

export async function buildApp(o: AppOptions) {
  const { config } = o;
  const db = o.db ?? Db.open(config.dataDir);
  const auth = new Auth(db, config.sessionSecret, config.oidc.issuer);
  const events = new Events();
  const sync = new SyncStore(db, (userId, rev, deviceId) => events.send(userId, "change", { rev, deviceId }), o.now);
  const limiter = new RateLimiter();
  const audioSlots = new Map<number, number>();
  const base = config.basePath;
  const accounts = new Accounts(db, config);
  const pairings = new Pairings((t) => auth.hashToken("pair:" + t), o.now);
  const oidc = new OidcClient(config.oidc, `${config.publicUrl}${base}/auth/oidc/callback`, config.ssrfAllowHosts);

  const app: FastifyInstance = Fastify({
    trustProxy: config.trustProxy as any,
    bodyLimit: 1024 * 1024,
    routerOptions: { maxParamLength: 8192 },
    logger: o.logger ?? {
      level: config.logLevel,
      ...(o.logStream ? { stream: o.logStream } : {}),
      // Never log headers, bodies, query strings or client-supplied URLs beyond the path.
      serializers: {
        req: (r: FastifyRequest) => ({ method: r.method, path: r.url.split("?")[0].replace(/\/art\/.*/, "/art/…"), ip: r.ip, proto: r.protocol, host: r.host }),
        res: (r: any) => ({ status: r.statusCode }),
      },
      redact: ["req.headers", "password", "token", "*.password", "*.token"],
    },
  });
  const feeds = new Feeds(db, config.dataDir, app.log as any, config.ssrfAllowHosts);
  const serverQueue = new ServerQueue(db, sync, config.serverAutoQueue, o.now); // 26.12.4: new episodes into Up Next while no app is open
  feeds.onNewEpisodes = (_id, key, newIds) => { const n = serverQueue.onNewEpisodes(key, newIds); if (n) app.log.info({ feed: key, queued: n }, "server added new episodes to Up Next"); };
  const autoContent = new AutoContent(db, o.now); // 26.12.4: transcripts and chapters made by the person's own agent (mcp.ts)
  feeds.onFeedChanged = (feedId, key) => {
    for (const s of db.all("SELECT user_id FROM subscriptions WHERE feed_key=? AND deleted=0", key)) events.send(s.user_id, "feed", { feedId });
    if (key.startsWith("private:")) // 0.11.1 F3: the people whose show this private feed belongs to
      for (const s of db.all("SELECT user_id, settings FROM subscriptions WHERE deleted=0 AND (settings LIKE '%privateFeed%' OR settings LIKE '%bootlegFeed%')")) {
        const set = JSON.parse(s.settings); // 0.11.4: or whose bootleg feed it is
        if (privateKey(set.privateFeed ?? "") === key || privateKey(set.bootlegFeed ?? "") === key) events.send(s.user_id, "feed", { feedId });
      }
  };

  // ------------------------------------------------------------ errors, headers
  app.setErrorHandler((err: any, req, reply) => {
    if (err.wait) reply.header("retry-after", err.wait);
    if (err instanceof AuthError || err instanceof SyncError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof FetchError) return reply.code(err.code === "bad_url" ? 400 : 502).send({ error: err.code, message: err.message });
    if (err instanceof FeedParseError) return reply.code(422).send({ error: "bad_feed", message: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.code ?? "bad_request", message: err.message });
    req.log.error({ err: { message: err.message, stack: err.stack } }, "request failed");
    return reply.code(500).send({ error: "internal", message: "Internal error" });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: "not_found", message: "Not found" }));

  app.addHook("onRequest", async (req, reply) => {
    reply.headers({
      "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' https: http:; " +
        "connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
      "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
    });
    if (req.protocol === "https") reply.header("strict-transport-security", "max-age=31536000");
    // No Access-Control-* headers are ever sent: the API is same-origin for browsers, bearer tokens for apps.
  });

  // ------------------------------------------------------------ auth plumbing
  const cookieOf = (req: FastifyRequest): string | null => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const i = part.indexOf("=");
      if (part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
    }
    return null;
  };
  const secure = (req: FastifyRequest) => req.protocol === "https" || !!config.publicUrl?.startsWith("https:");
  const setCookie = (req: FastifyRequest, reply: FastifyReply, value: string, maxAge: number) =>
    reply.header("set-cookie", `${COOKIE}=${value}; Path=${base || "/"}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure(req) ? "; Secure" : ""}`);

  /** Cross-site requests are refused outright, whatever credentials they carry. */
  const sameOrigin = (req: FastifyRequest) => {
    const site = req.headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none") throw new AuthError(403, "cross_site", "Cross-site request refused");
    const origin = req.headers.origin;
    if (origin && origin !== `${req.protocol}://${req.host}` && origin !== config.publicUrl)
      throw new AuthError(403, "bad_origin", "Origin does not match this server (check TRUST_PROXY / PUBLIC_URL)");
  };

  const authenticate = async (req: Req) => {
    const h = req.headers.authorization;
    let p: Principal | null = null;
    if (h) {
      const m = /^Bearer (pct_[\w-]{20,100})$/.exec(h);
      p = m ? auth.byToken(m[1]) : null;
    } else {
      const c = cookieOf(req);
      p = c ? auth.bySession(c) : null;
      if (p && req.method !== "GET" && req.method !== "HEAD") {
        sameOrigin(req);
        const t = req.headers["x-csrf-token"];
        if (typeof t !== "string" || !safeEqual(t, p.csrf!)) throw new AuthError(403, "csrf", "Missing or invalid CSRF token");
      }
    }
    if (!p) throw new AuthError(401, "unauthorized", "Sign in required");
    req.principal = p;
  };
  const adminOnly = async (req: Req) => { if (!req.principal!.isAdmin) throw new AuthError(403, "forbidden", "Administrators only"); };
  // Account management needs an interactive browser session; a leaked device token can't manage users.
  const cookieOnly = async (req: Req) => { if (req.principal!.via !== "cookie") throw new AuthError(403, "forbidden", "Use the web client for this"); };

  const me = (p: Principal) => ({ user: { id: p.userId, username: p.username, isAdmin: p.isAdmin }, deviceId: p.deviceId, deviceName: p.deviceName, csrf: p.csrf, version: config.version });
  const browserName = (ua = "") => {
    const b = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
    const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "";
    return os ? `${b} on ${os}` : b;
  };
  const deviceName = (v: unknown, fallback: string) => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 60) : "") || fallback;

  // ------------------------------------------------------------ URLs handed to the client
  const b64 = (s: string) => Buffer.from(s).toString("base64url");
  /** Art goes through us: signed, so the endpoint can't be used to fetch arbitrary URLs. */
  const artUrl = (u: string | null | undefined): string | null => {
    if (!u) return null;
    if (u.startsWith("chapter:")) return `${base}/api/v1/chapter-art/${u.slice(8)}`;
    return httpUrl(u) ? `${base}/api/v1/art/${auth.sign("art:" + u)}/${b64(u)}` : null;
  };
  const audioProxy = (id: number) => `${base}/api/v1/audio/${id}`;

  const ep = (e: Row) => ({
    id: e.id, feedId: e.feed_id, feedUrl: e.feed_url, guid: e.guid, title: e.title, podcast: e.podcast, audioUrl: e.audio_url, audioProxy: audioProxy(e.proxy_id ?? e.id),
    mime: e.mime, size: e.size, durationMs: e.duration_ms ?? e.s_duration ?? null, pubDate: e.pub_date, image: artUrl(e.image ?? e.embedded_art ?? e.feed_image),
    podcastImage: artUrl(e.feed_image), link: e.link, number: e.number, type: e.type, played: !!e.played, positionMs: e.position_ms ?? 0,
    positionAt: e.position_at ?? 0, lastPlayedAt: e.last_played_at ?? null, completedAt: e.completed_at ?? null,
    hasTranscript: !!e.transcripts && e.transcript_source !== "none", numbering: e.numbering ?? null,
    ...(e.bootleg ? { bootleg: true } : {}),
  });
  const EP = `SELECT e.id,e.feed_id,e.guid,e.title,e.audio_url,e.mime,e.size,e.duration_ms,e.pub_date,e.image,e.embedded_art,e.link,e.number,e.type,e.transcripts,e.transcript_source,e.persons,f.persons feed_persons,e.alternates,e.numbering,
    f.title podcast, f.image feed_image, f.url feed_url, f.key feed_key, s.played, s.position_ms, s.position_at, s.last_played_at, s.completed_at, s.duration_ms s_duration
    FROM episodes e JOIN feeds f ON f.id=e.feed_id LEFT JOIN episode_state s ON s.user_id=? AND s.feed_key=f.key AND s.guid=e.guid`;
  const num = (v: any, name = "id") => { const n = Number(v); if (!Number.isSafeInteger(n) || n <= 0) throw new AuthError(400, "bad_request", `Invalid ${name}`); return n; };
  const ids = (v: any, max = 5000): number[] => {
    if (!Array.isArray(v) || v.length > max) throw new AuthError(400, "bad_request", "Expected a list of ids");
    return v.map((x) => num(x));
  };
  /** Episodes are only visible to users subscribed to (or with state in / queueing) their feed. */
  const feedOf = (userId: number, feedId: number): Row => {
    const f = db.get("SELECT f.*, s.settings, s.deleted, s.title s_title FROM feeds f JOIN subscriptions s ON s.feed_key=f.key AND s.user_id=? WHERE f.id=?", userId, feedId);
    if (!f) throw new AuthError(404, "not_found", "Podcast not found");
    return f;
  };
  // ---------------------------------------------------------- 0.11.1 F3: a show with a private (paid) feed, as one list
  /** The person's private feed row for a show (by the public feed key), or null. */
  const sourceRowOf = (which: "privateFeed" | "bootlegFeed") => (userId: number, pubKey: string): Row | null => {
    const s = db.get("SELECT settings FROM subscriptions WHERE user_id=? AND feed_key=?", userId, pubKey);
    const url = s ? JSON.parse(s.settings)[which] : null;
    return typeof url === "string" ? db.get("SELECT id, key, error, fetched_at FROM feeds WHERE key=?", privateKey(url)) ?? null : null;
  };
  const privateRowOf = sourceRowOf("privateFeed");
  /** 0.11.4: the person's bootleg feed row for a show, or null. */
  const bootlegRowOf = sourceRowOf("bootlegFeed");
  const stateFor = (userId: number, key: string, guid: string) =>
    db.get("SELECT played, position_ms, position_at, last_played_at, completed_at, duration_ms s_duration FROM episode_state WHERE user_id=? AND feed_key=? AND guid=?", userId, key, guid);
  /**
   * The show's episodes merged with its private feed, with the same rules (and identities) as the apps: positions and played
   * state live under the public feed and the identity the apps use. Rows from the private feed are presented as the show's.
   */
  const mergedShow = (userId: number, pub: Row /* public feed row */, priv: Row | null, boot: Row | null = null): Row[] => {
    const pubRows = db.all(`${EP} WHERE e.feed_id=? ORDER BY e.pub_date DESC, e.id DESC`, userId, pub.id);
    const privRows = priv ? db.all(`${EP} WHERE e.feed_id=? ORDER BY e.pub_date DESC, e.id DESC`, userId, priv.id) : [];
    const bootRows = boot ? db.all(`${EP} WHERE e.feed_id=? ORDER BY e.pub_date DESC, e.id DESC`, userId, boot.id) : [];
    type M = { guid: string; title: string; pubDate: number | null; audioUrl: string; pubRow?: Row; privRow?: Row; bootRow?: Row };
    const asM = (r: Row, k: "pubRow" | "privRow" | "bootRow"): M => ({ guid: r.guid, title: r.title, pubDate: r.pub_date, audioUrl: r.audio_url, [k]: r });
    const pubGuids = new Set(pubRows.map((r) => r.guid)), bootGuids = new Set(bootRows.map((r) => r.guid));
    // What the apps have stored: the public episodes, plus identities they gave private or bootleg episodes (seen in the person's state).
    const known: KnownEp[] = [
      ...pubRows.map((r) => ({ guid: r.guid, title: r.title, pubDate: r.pub_date, audioUrl: r.audio_url, fromPrivate: false })),
      ...db.all("SELECT guid, title, pub_date, enclosure_url FROM episode_state WHERE user_id=? AND feed_key=?", userId, pub.key)
        .filter((s) => !pubGuids.has(s.guid)).map((s) => ({ guid: s.guid, title: s.title ?? "", pubDate: s.pub_date, audioUrl: s.enclosure_url ?? "",
          // Only a show with a private feed can have private identities; without one, unrelated old state rows must not attract twins.
          fromPrivate: !!priv && !bootGuids.has(s.guid), fromBootleg: bootGuids.has(s.guid) })),
    ];
    const privList = !priv ? [] : priv.error && !privRows.length ? null : privRows.map((r) => asM(r, "privRow"));
    const merged = mergeSources<M>(known, adoptIdentities(pubRows.map((r) => asM(r, "pubRow")), known), privList && adoptIdentities(privList, known),
      (b, f) => ({ ...b, privRow: f.privRow }));
    // 0.11.4: bootleg episodes that have no edited (public or paid) version yet.
    const bootOnly = layerBootleg(merged, bootRows.map((r) => asM(r, "bootRow")), known).map((ep) => ({ guid: ep.guid, ep, fromPrivate: false, bootleg: true }));
    return [...merged, ...bootOnly].map((m) => {
      const own = m.ep.privRow ?? m.ep.bootRow;
      const base: Row = m.ep.pubRow
        ? { ...m.ep.pubRow, pub_audio_url: m.ep.pubRow.audio_url, audio_url: m.ep.privRow?.audio_url ?? m.ep.pubRow.audio_url, proxy_id: m.ep.privRow?.id,
            duration_ms: m.ep.privRow?.duration_ms ?? m.ep.pubRow.duration_ms }
        : { ...own!, feed_id: pub.id, feed_url: pub.url, feed_key: pub.key, podcast: pub.title, feed_image: pub.image, private_only: true, bootleg: !!m.ep.bootRow && !m.ep.privRow };
      if (own && !m.ep.pubRow || m.guid !== base.guid) {
        const st = stateFor(userId, pub.key, m.guid) ?? {};
        Object.assign(base, { played: st.played ?? 0, position_ms: st.position_ms ?? 0, position_at: st.position_at ?? 0, last_played_at: st.last_played_at ?? null,
          completed_at: st.completed_at ?? null, s_duration: st.s_duration ?? null });
      }
      base.guid = m.guid;
      return base;
    }).sort((a, b) => (b.pub_date ?? 0) - (a.pub_date ?? 0));
  };
  /** The show's episodes as the person sees them: merged with their private and bootleg feeds when they have them. */
  const showEpisodes = (userId: number, f: Row): Row[] => {
    const pr = privateRowOf(userId, f.key), br = bootlegRowOf(userId, f.key);
    return pr || br ? mergedShow(userId, f, pr, br) : db.all(`${EP} WHERE e.feed_id=? ORDER BY e.pub_date DESC, e.id DESC`, userId, f.id);
  };
  const episodeOf = (userId: number, id: number): Row => {
    const e = db.get(`${EP} WHERE e.id=? AND EXISTS(SELECT 1 FROM subscriptions x WHERE x.user_id=? AND x.feed_key=f.key)`, userId, id, userId);
    if (e) {
      const priv = privateRowOf(userId, e.feed_key), boot = bootlegRowOf(userId, e.feed_key);
      if (!priv && !boot) return e;
      const pub = db.get("SELECT * FROM feeds WHERE id=?", e.feed_id)!;
      return mergedShow(userId, pub, priv, boot).find((m) => m.id === id) ?? e;
    }
    // An episode of a private feed: only for the person who attached it, presented as an episode of their show.
    const raw = db.get("SELECT f.key FROM episodes x JOIN feeds f ON f.id=x.feed_id WHERE x.id=?", id);
    if (raw?.key?.startsWith("private:")) {
      for (const s of db.all("SELECT feed_key, settings FROM subscriptions WHERE user_id=? AND deleted=0 AND (settings LIKE '%privateFeed%' OR settings LIKE '%bootlegFeed%')", userId)) {
        const set = JSON.parse(s.settings);
        if (![set.privateFeed, set.bootlegFeed].some((u) => typeof u === "string" && privateKey(u) === raw.key)) continue;
        const pub = db.get("SELECT * FROM feeds WHERE key=?", s.feed_key)!;
        const m = mergedShow(userId, pub, privateRowOf(userId, s.feed_key), bootlegRowOf(userId, s.feed_key)).find((x) => x.id === id);
        if (m) return m;
      }
    }
    throw new AuthError(404, "not_found", "Episode not found");
  };
  /** podcast:person lists with their pictures through the art proxy (0.11). An episode without its own uses the show's. */
  // `imgUrl` keeps the feed's own picture address (0.11.4): it identifies the person when their page is asked for (/api/v1/people/shows).
  const personsOut = (json: string | null | undefined) => (json ? (JSON.parse(json) as any[]) : []).map((p) => ({ ...p, imgUrl: p.img ?? null, img: artUrl(p.img) }));
  const ref = (e: Row) => ({ feedUrl: e.feed_url as string, guid: e.guid as string, enclosureUrl: (e.pub_audio_url ?? e.audio_url) as string, title: e.title as string, pubDate: e.pub_date as number | null });

  // ------------------------------------------------------------ public routes
  await app.register(async (r) => {
    r.get("/healthz", { logLevel: "silent" }, async () => { db.get("SELECT 1"); return { ok: true, version: config.version }; });

    // passwordLogin, registrationOpen and setupRequired are always false since 0.8. They stay in the answer because
    // installed apps read them: passwordLogin: false makes them hide their password form.
    const info = () => ({
      name: "Patchcast Sync", version: config.version, api: 1, setupRequired: false, registrationOpen: false, passwordLogin: false,
      oidc: { enabled: true, providerName: config.oidc.providerName },
    });
    r.get("/api/v1/status", async () => info());
    r.get("/api/v1/server-info", async () => info());

    const startSession = (req: Req, reply: FastifyReply, userId: number, idToken: string | null = null) => {
      const s = auth.createSession(userId, browserName(req.headers["user-agent"]), idToken);
      setCookie(req, reply, s.id, SESSION_MS / 1000);
      reply.header("cache-control", "no-store");
      return me(auth.bySession(s.id)!);
    };
    oidcRoutes(r, { config, auth, accounts, client: oidc, limiter, secure, sameOrigin, deviceName, startSession, deviceCreated: (u) => events.send(u, "devices", {}), now: o.now });

    // ---- device pairing (Apple TV and other devices without a sign-in browser). See pairing.ts and docs/SYNC_API.md.
    r.post("/api/v1/auth/pair/start", async (req, reply) => {
      sameOrigin(req);
      const wait = limiter.takeIp("pair-start", req.ip, 30);
      if (wait) throw Object.assign(new AuthError(429, "rate_limited", `Too many pairing attempts. Try again in ${Math.ceil(wait / 60)} min.`), { wait });
      const s = pairings.start(deviceName((req.body as any)?.deviceName, "TV"));
      const verifyUrl = `${config.publicUrl}${base}/pair`;
      reply.header("cache-control", "no-store");
      return { ...s, verifyUrl, verifyUrlComplete: `${verifyUrl}?code=${s.userCode.replace("-", "")}` };
    });
    r.post("/api/v1/auth/pair/poll", async (req, reply) => {
      sameOrigin(req);
      reply.header("cache-control", "no-store");
      const res = pairings.poll((req.body as any)?.pairCode);
      if (res.status === "pending") return res;
      const user = auth.user(res.userId);
      if (!user) throw new AuthError(400, "expired", "This pairing code has expired. Start again for a new code.");
      const dev = auth.createDevice(user.id, res.deviceName);
      events.send(user.id, "devices", {});
      req.log.info({ userId: user.id }, "device paired");
      return { status: "approved", token: dev.token, deviceId: dev.deviceId, user: { id: user.id, username: user.username, isAdmin: !!user.is_admin }, version: config.version };
    });

    // ---------------------------------------------------------- everything below needs a signed-in user
    await r.register(async (a) => {
      a.addHook("onRequest", authenticate);
      a.addHook("onSend", async (_req, reply, payload) => { if (!reply.getHeader("cache-control")) reply.header("cache-control", "no-store"); return payload; });
      const P = (req: FastifyRequest) => (req as Req).principal!;

      a.get("/api/v1/me", async (req) => me(P(req)));
      a.post("/api/v1/auth/logout", async (req, reply) => {
        const p = P(req);
        const s = p.sessionHash ? db.get("SELECT via,id_token FROM sessions WHERE id_hash=?", p.sessionHash) : undefined;
        db.run("DELETE FROM devices WHERE id=?", p.deviceId);
        events.drop((c) => c.deviceId === p.deviceId);
        if (p.via === "cookie") setCookie(req, reply, "", 0);
        // Optional "sign out of the provider too". The local session is gone either way.
        let endSessionUrl: string | null = null;
        if (s?.via === "oidc" && (req.body as any)?.provider === true)
          endSessionUrl = await oidc.logoutUrl(s.id_token ? auth.unseal(s.id_token) : null, `${config.publicUrl}${base}/`).catch(() => null);
        return { ok: true, endSessionUrl };
      });
      // Feature 8 (0.10.0): delete my own account and everything stored for it (Apple 5.1.1(v)). The provider's account is never touched.
      a.delete("/api/v1/me", async (req, reply) => {
        const p = P(req), b = (req.body ?? {}) as any;
        if (typeof b.confirm !== "string" || b.confirm.trim().toLowerCase() !== p.username.toLowerCase())
          throw new AuthError(400, "confirm_required", "Type your user name to confirm");
        if (p.via === "cookie") {
          // A browser left signed in must not be enough: a sign-in from the last 15 minutes is required.
          const s = db.get("SELECT created_at FROM sessions WHERE id_hash=?", p.sessionHash);
          if (!s || Date.now() - s.created_at > 15 * 60_000) throw new AuthError(403, "reauth_required", "Sign in again, then delete your account within 15 minutes");
        }
        if (p.isAdmin) {
          const admins = (db.get("SELECT COUNT(*) n FROM users WHERE is_admin=1") as any).n, users = (db.get("SELECT COUNT(*) n FROM users") as any).n;
          if (admins <= 1 && users > 1) throw new AuthError(409, "last_admin", "You are the only administrator: give someone else administrator rights first (OIDC_ADMIN_GROUPS), or delete the other accounts");
        }
        db.run("DELETE FROM users WHERE id=?", p.userId); // cascades: devices, sessions, identity link, subscriptions, history, queue, settings, ratings
        dropOrphanPrivateFeeds(db); // 0.11.1 F3: and the private feeds (their addresses carry the person's tokens)
        events.drop((c) => c.userId === p.userId);
        if (p.via === "cookie") setCookie(req, reply, "", 0);
        req.log.info("an account deleted itself");
        return { deleted: true };
      });
      a.get("/api/v1/me/account", { preHandler: cookieOnly }, async (req) => accounts.describe(P(req)));

      // ---- approving a pairing (web player, or an app with its device token)
      const pending = (req: FastifyRequest) => {
        const p = P(req), wait = limiter.takeIp("pair-lookup", `user${p.userId}`, 30);
        if (wait) throw Object.assign(new AuthError(429, "rate_limited", `Too many codes tried. Try again in ${Math.ceil(wait / 60)} min.`), { wait });
        const x = pairings.lookup((req.params as any).code);
        if (!x) throw new AuthError(404, "not_found", "That code isn't valid or has expired. Check the code on your TV; it changes every 10 minutes.");
        limiter.successIp("pair-lookup", `user${p.userId}`);
        return x;
      };
      a.get("/api/v1/pair/:code", async (req) => {
        const x = pending(req);
        return { userCode: formatUserCode(x.userCode), deviceName: x.deviceName, createdAt: x.created, expiresAt: x.expires };
      });
      a.post("/api/v1/pair/:code/approve", async (req) => {
        const x = pending(req);
        pairings.decide(x, P(req).userId);
        return { ok: true, deviceName: x.deviceName };
      });
      a.post("/api/v1/pair/:code/deny", async (req) => {
        pairings.decide(pending(req), null);
        return { ok: true };
      });

      // ---- devices
      a.get("/api/v1/devices", async (req) => ({
        devices: db.all("SELECT id,name,kind,created_at createdAt,last_seen lastSeen FROM devices WHERE user_id=? ORDER BY last_seen DESC", P(req).userId)
          .map((d) => ({ ...d, current: d.id === P(req).deviceId })),
      }));
      a.patch("/api/v1/devices/:id", async (req) => {
        const n = deviceName((req.body as any)?.name, "");
        if (!n) throw new AuthError(400, "bad_request", "Name is required");
        const r = db.run("UPDATE devices SET name=? WHERE id=? AND user_id=?", n, (req.params as any).id, P(req).userId);
        if (!r.changes) throw new AuthError(404, "not_found", "Device not found");
        return { ok: true };
      });
      a.delete("/api/v1/devices/:id", async (req) => {
        const p = P(req), id = (req.params as any).id;
        if (p.via === "token" && id !== p.deviceId) throw new AuthError(403, "forbidden", "A device can only revoke itself");
        const r = db.run("DELETE FROM devices WHERE id=? AND user_id=?", id, p.userId);
        if (!r.changes) throw new AuthError(404, "not_found", "Device not found");
        events.drop((c) => c.deviceId === id);
        events.send(p.userId, "devices", {});
        return { ok: true };
      });

      // ---- users (admin)
      const admin = { preHandler: [adminOnly, cookieOnly] };
      // Accounts are created by signing in; there is no "create user". `oidc: false` marks an account left over from
      // 0.7 that has no identity at this provider and so can't sign in any more.
      a.get("/api/v1/users", admin, async () => ({
        autoCreate: config.oidc.autoCreate, providerName: config.oidc.providerName,
        users: db.all(`SELECT id,username,display_name displayName,is_admin isAdmin,created_at createdAt,EXISTS(SELECT 1 FROM identities i WHERE i.user_id=u.id AND i.issuer=?) oidc,
          (SELECT email FROM identities i WHERE i.user_id=u.id AND i.issuer=?) email,(SELECT last_login_at FROM identities i WHERE i.user_id=u.id AND i.issuer=?) lastLoginAt,
          (SELECT COUNT(*) FROM subscriptions s WHERE s.user_id=u.id AND deleted=0) podcasts FROM users u ORDER BY id`, config.oidc.issuer, config.oidc.issuer, config.oidc.issuer)
          .map((u) => ({ ...u, isAdmin: !!u.isAdmin, oidc: !!u.oidc })),
      }));
      a.delete("/api/v1/users/:id", admin, async (req) => {
        const id = num((req.params as any).id);
        if (id === P(req).userId) throw new AuthError(400, "bad_request", "You can't delete your own account");
        if (!db.run("DELETE FROM users WHERE id=?", id).changes) throw new AuthError(404, "not_found", "User not found");
        dropOrphanPrivateFeeds(db);
        events.drop((c) => c.userId === id);
        return { ok: true };
      });

      // ---- sync API
      a.get("/api/v1/sync", async (req) => {
        const q = req.query as any;
        const since = Number(q.since ?? 0);
        if (!Number.isSafeInteger(since) || since < 0) throw new AuthError(400, "bad_request", "since must be a non-negative integer");
        const p = P(req);
        const out = sync.pull(p.userId, since, { limit: q.limit ? num(q.limit, "limit") : undefined, feedUrl: typeof q.feed === "string" ? q.feed : undefined });
        const latest = sync.latest(p.userId);
        return { ...out, latest: latest ? stateOut(latest) : null, deviceId: p.deviceId };
      });
      a.post("/api/v1/sync", { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
        const p = P(req), b = req.body as any;
        const known = new Set(Array.isArray(b?.subscriptions) ? db.all("SELECT feed_key FROM subscriptions WHERE user_id=? AND deleted=0", p.userId).map((s) => s.feed_key) : []);
        const res = sync.push(p.userId, p.deviceId, b);
        if (b?.live && typeof b.live === "object" && !res.duplicate) broadcastLive(p, b.live);
        // Newly pushed subscriptions are fetched straight away so the web client has their episodes.
        for (const s of Array.isArray(b?.subscriptions) ? b.subscriptions : []) {
          const key = feedKey(String(s.feedUrl ?? ""));
          if (s.deleted || known.has(key)) continue;
          const f = db.get("SELECT id FROM feeds WHERE key=? AND fetched_at IS NULL", key);
          if (f) void feeds.refreshFeed(f.id);
        }
        return res;
      });
      const broadcastLive = (p: Principal, l: any) => {
        if (typeof l.feedUrl !== "string") return;
        const r = sync.resolve(l);
        const e = db.get("SELECT e.id FROM episodes e JOIN feeds f ON f.id=e.feed_id WHERE f.key=? AND e.guid=?", r.feedKey, r.guid);
        events.send(p.userId, "progress", {
          deviceId: p.deviceId, deviceName: p.deviceName, feedUrl: r.feedUrl, guid: r.guid, enclosureUrl: r.enclosureUrl, episodeId: e?.id ?? null, title: r.title,
          positionMs: Math.max(0, Math.round(Number(l.positionMs) || 0)), durationMs: Number(l.durationMs) || null, playing: !!l.playing, at: Date.now(),
        });
      };
      a.get("/api/v1/events", { logLevel: "warn" }, (req, reply) => {
        const p = P(req);
        reply.hijack();
        const res = reply.raw;
        res.writeHead(200, { ...(reply.getHeaders() as any), "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", "x-accel-buffering": "no", connection: "keep-alive" });
        res.write(`retry: 5000\nevent: hello\ndata: ${JSON.stringify({ rev: sync.rev(p.userId), deviceId: p.deviceId })}\n\n`);
        if (!events.add(p.userId, p.deviceId, res)) res.end();
      });

      // ---- library
      a.get("/api/v1/library", async (req) => {
        const u = P(req).userId;
        const rows = db.all(`SELECT s.*, f.id feed_id, f.title f_title, f.author, f.image, f.error, f.fetched_at,
          (SELECT COUNT(*) FROM episodes e WHERE e.feed_id=f.id) total,
          (SELECT COUNT(*) FROM episodes e JOIN episode_state st ON st.user_id=s.user_id AND st.feed_key=f.key AND st.guid=e.guid AND st.played=1 WHERE e.feed_id=f.id) played
          FROM subscriptions s JOIN feeds f ON f.key=s.feed_key WHERE s.user_id=? AND s.deleted=0`, u);
        return {
          podcasts: rows.map((r) => ({
            id: r.feed_id, feedUrl: r.feed_url, title: r.f_title ?? r.title ?? r.feed_url, author: r.author, image: artUrl(r.image), error: r.error, fetchedAt: r.fetched_at,
            total: r.total, unplayed: r.total - r.played, settings: settingsForBrowser(r.settings), privateFeed: privateFeedOut(JSON.parse(r.settings).privateFeed), bootlegFeed: bootlegFeedOut(JSON.parse(r.settings)), addedAt: r.added_at, rating: sync.rating(u, r.feed_key),
            releases: db.all("SELECT pub_date p, type t FROM episodes WHERE feed_id=? AND pub_date IS NOT NULL ORDER BY pub_date DESC LIMIT 40", r.feed_id).map((x) => [x.p, x.t]),
          })).sort((x, y) => x.title.localeCompare(y.title, "en", { sensitivity: "base" })),
        };
      });
      a.get("/api/v1/podcasts/:id", async (req) => {
        const u = P(req).userId, f = feedOf(u, num((req.params as any).id));
        return {
          id: f.id, feedUrl: f.url, title: f.title ?? f.s_title ?? f.url, author: f.author, description: notes(f.description), image: artUrl(f.image), link: f.link,
          error: f.error, fetchedAt: f.fetched_at, subscribed: !f.deleted, settings: settingsForBrowser(f.settings), privateFeed: privateFeedOut(JSON.parse(f.settings).privateFeed), rating: sync.rating(u, f.key), persons: personsOut(f.persons),
          funding: f.funding ? JSON.parse(f.funding) : [], guid: f.guid ?? null, medium: f.medium ?? null, locked: !!f.locked,
          youtubeChannel: showChannel(JSON.parse(f.settings).youtubeChannel, f.link),
          bootlegFeed: bootlegFeedOut(JSON.parse(f.settings)),
          // 26.12.7: marked when the show's title filter hides them (the page lists them on request, like the apps).
          episodes: ((st) => showEpisodes(u, f).map((e) => ({ ...ep(e), filtered: titleFilterHides(e.title ?? "", st.titleInclude, st.titleExclude) })))(JSON.parse(f.settings ?? "{}")),
        };
      });
      // 0.11.4: people (podcast:person) across the user's own library. Derived from the feeds, nothing stored or synced.
      const peopleSources = (u: number): PeopleSource[] => {
        const feedsOf = db.all(`SELECT f.id, f.title, f.image, f.persons, s.title s_title, f.url FROM subscriptions s JOIN feeds f ON f.key=s.feed_key
          WHERE s.user_id=? AND s.deleted=0`, u);
        const eps = new Map<number, PersonRef[][]>();
        for (const r of db.all(`SELECT e.feed_id, e.persons FROM episodes e JOIN feeds f ON f.id=e.feed_id JOIN subscriptions s ON s.feed_key=f.key
          WHERE s.user_id=? AND s.deleted=0 AND e.persons IS NOT NULL`, u)) {
          const list = eps.get(r.feed_id) ?? [];
          list.push(JSON.parse(r.persons));
          eps.set(r.feed_id, list);
        }
        return feedsOf.map((f) => ({ podcastId: f.id, title: f.title ?? f.s_title ?? f.url, image: f.image, persons: f.persons ? JSON.parse(f.persons) : [], episodePersons: eps.get(f.id) ?? [] }));
      };
      a.get("/api/v1/people", async (req) => ({ people: peopleIndex(peopleSources(P(req).userId)).map((p) => ({ ...p, imgUrl: p.img, img: artUrl(p.img) })) }));
      a.get("/api/v1/people/shows", async (req) => {
        const q = req.query as Record<string, string | undefined>;
        const name = (q.name ?? "").trim();
        if (!name || name.length > 200) throw new AuthError(400, "bad_request", "Expected a name");
        const person: PersonRef = { name, role: q.role, img: q.img || null, href: q.href || null };
        const from = q.from ? num(q.from, "from") : null;
        return { shows: personShows(person, peopleSources(P(req).userId), from).map(({ image, ...s }) => ({ ...s, image: artUrl(image) })) };
      });
      a.get("/api/v1/episodes/:id", async (req) => {
        const u = P(req).userId, e = episodeOf(u, num((req.params as any).id));
        const d = db.get("SELECT description FROM episodes WHERE id=?", e.id)!;
        const st = sync.state(u, e.feed_key, e.guid);
        const alts: Alternate[] = e.alternates ? JSON.parse(e.alternates) : [];
        return { ...ep(e), ...(autoContent.hasTranscript(u, e.id, e.audio_url) ? { hasTranscript: true } : {}), notes: notes(d.description), persons: personsOut(e.persons ?? e.feed_persons), alternates: alts, video: pickVideo(alts), lastDevice: st?.position_device ? { id: st.position_device, name: st.dname } : null };
      });
      // 0.11.0 F1: "Watch on YouTube". Separate from GET /episodes/:id because it may fetch the channel's RSS (≤ 10 s, cached).
      const youtubeOf = async (u: number, e: Row) => {
        const sub = db.get("SELECT s.settings, f.link FROM subscriptions s JOIN feeds f ON f.key=s.feed_key WHERE s.user_id=? AND s.feed_key=?", u, e.feed_key);
        const set = sub ? JSON.parse(sub.settings) : {};
        const manual = set.youtubeVideos?.[e.guid];
        const declared = declaredVideo({ link: e.link, alternates: e.alternates ? JSON.parse(e.alternates) : [] });
        const channel = showChannel(set.youtubeChannel, sub?.link);
        const videos = manual === undefined && !declared && channel ? await feeds.youtubeVideos(channel.id) : null;
        return { youtube: resolveYouTube({ manual, declared, videos, episode: { title: e.title, pubDate: e.pub_date } }), channel,
          manual: manual === undefined ? null : manual, checked: videos !== null || manual !== undefined || !!declared || !channel };
      };
      a.get("/api/v1/episodes/:id/youtube", async (req) => {
        const u = P(req).userId;
        return youtubeOf(u, episodeOf(u, num((req.params as any).id)));
      });
      /** Link a video by hand ({video: URL or id}), never show one ({video: ""}) or go back to automatic ({video: null}). Synced. */
      a.put("/api/v1/episodes/:id/youtube", async (req) => {
        const p = P(req), e = episodeOf(p.userId, num((req.params as any).id));
        const v = (req.body as any)?.video;
        const id = v === null || v === "" ? v : typeof v === "string" && v.length <= 2048 ? videoId(v, true) : null;
        if (id === null && v !== null) throw new AuthError(400, "bad_video", "That isn't a YouTube video link");
        const sub = db.get("SELECT settings FROM subscriptions WHERE user_id=? AND feed_key=?", p.userId, e.feed_key)!;
        const map = { ...(JSON.parse(sub.settings).youtubeVideos ?? {}) };
        if (id === null) delete map[e.guid]; else { delete map[e.guid]; map[e.guid] = id; }
        const keys = Object.keys(map);
        if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete map[k]; // oldest links go first
        sync.push(p.userId, p.deviceId, { subscriptions: [{ feedUrl: e.feed_url, settings: { youtubeVideos: map }, settingsChangedAt: Date.now() }] });
        return youtubeOf(p.userId, episodeOf(p.userId, e.id));
      });
      a.get("/api/v1/episodes/:id/chapters", async (req) => {
        const e = episodeOf(P(req).userId, num((req.params as any).id));
        let list: Chapter[] = await feeds.chapters(e.id);
        const fresh = db.get("SELECT image, embedded_art, chapters_source FROM episodes WHERE id=?", e.id)!;
        // 26.12.4: the publisher's chapters win; with none, the ones the person's own agent made (marked "auto").
        const generated = list.length ? null : autoContent.get(P(req).userId, e.id, e.audio_url)?.chapters ?? null;
        if (generated?.length) list = generated;
        return { source: generated?.length ? "auto" : fresh.chapters_source ?? "none", chapters: list.map((c) => ({ ...c, image: artUrl(c.image), url: httpUrl(c.url) })), image: artUrl(fresh.image ?? fresh.embedded_art ?? e.feed_image) };
      });
      // 0.11.0: Podcasting 2.0 transcript, parsed into lines (timed for VTT/SRT/JSON). 404 when the episode has none.
      a.get("/api/v1/episodes/:id/transcript", async (req) => {
        const e = episodeOf(P(req).userId, num((req.params as any).id));
        let t = e.transcripts ? await feeds.transcript(e.id) : null;
        if (!t) { // 26.12.4: with no publisher transcript, the one the person's own agent made
          const g = autoContent.get(P(req).userId, e.id, e.audio_url)?.transcript;
          if (g) return { ...g, source: "auto", language: null };
        }
        if (!t) throw new AuthError(404, "no_transcript", e.transcripts ? "The transcript couldn't be loaded" : "This episode has no transcript");
        return t;
      });
      a.get("/api/v1/new", async (req) => {
        const u = P(req).userId, days = Math.min(Math.max(Number((req.query as any).days) || 14, 1), 365);
        // 26.12.7: episodes the show's title filter hides are left out, as in the apps' New episodes.
        return {
          episodes: db.all(`${EP.replace(" FROM episodes", ", json_extract(sub.settings,'$.titleInclude') t_inc, json_extract(sub.settings,'$.titleExclude') t_exc FROM episodes")} JOIN subscriptions sub ON sub.user_id=? AND sub.feed_key=f.key AND sub.deleted=0
            WHERE e.pub_date>? AND COALESCE(s.played,0)=0 AND COALESCE(json_extract(sub.settings,'$.exclude'),0)=0
            ORDER BY COALESCE(json_extract(sub.settings,'$.priority'),1000000), e.pub_date DESC LIMIT 300`, u, u, Date.now() - days * 86_400_000)
            .filter((e) => !titleFilterHides(e.title ?? "", e.t_inc, e.t_exc)).map(ep),
        };
      });
      a.get("/api/v1/queue", async (req) => {
        const u = P(req).userId;
        let hidden = 0;
        const items = sync.queue(u).flatMap((q) => {
          const e = db.get(`${EP} WHERE f.key=? AND e.guid=?`, u, q.feed_key, q.guid);
          if (!e) { hidden++; return []; }
          return [{ ...ep(e), auto: !!q.auto }];
        });
        return { items, hidden };
      });
      a.put("/api/v1/queue", async (req) => {
        const p = P(req), b = (req.body ?? {}) as any;
        const toRef = (id: number) => ref(episodeOf(p.userId, id));
        const auto = new Set(ids(b.auto ?? []));
        const res = sync.push(p.userId, p.deviceId, { queue: { base: ids(b.base ?? []).map(toRef), items: ids(b.items).map((id) => ({ ...toRef(id), auto: auto.has(id) })) } });
        return { rev: res.rev, changed: res.queue };
      });
      a.post("/api/v1/episodes/played", async (req) => {
        const p = P(req), b = (req.body ?? {}) as any;
        if (typeof b.played !== "boolean") throw new AuthError(400, "bad_request", "played must be true or false");
        const now = Date.now();
        const res = sync.push(p.userId, p.deviceId, {
          episodes: ids(b.ids).map((id) => ({ ...ref(episodeOf(p.userId, id)), played: b.played, explicitUnplayed: !b.played, playedChangedAt: now, ...(b.played ? {} : { positionMs: 0, positionChangedAt: now }) } as EpisodeChange)),
        });
        return { rev: res.rev, changed: res.episodes };
      });
      a.post("/api/v1/episodes/:id/progress", { logLevel: "warn" }, async (req) => {
        const p = P(req), b = (req.body ?? {}) as any, e = episodeOf(p.userId, num((req.params as any).id));
        const position = Math.max(0, Math.round(Number(b.positionMs) || 0));
        const res = sync.push(p.userId, p.deviceId, {
          pushId: b.pushId, clientTime: b.clientTime,
          episodes: [{ ...ref(e), ...(b.finished ? { played: true, playedChangedAt: b.changedAt } : { positionMs: position, positionChangedAt: b.changedAt }), durationMs: b.durationMs }],
        });
        if (!res.duplicate) broadcastLive(p, { ...ref(e), positionMs: position, durationMs: b.durationMs, playing: b.playing });
        return { rev: res.rev };
      });
      // Feature 2 (0.10.0): a random episode of a subscribed podcast for "shuffle when Up Next ends" (web player).
      a.get("/api/v1/shuffle", async (req) => {
        const u = P(req).userId, exclude = Number((req.query as any).exclude) || 0;
        const cands = db.all(`SELECT e.id, s.last_played_at FROM episodes e JOIN feeds f ON f.id=e.feed_id
          JOIN subscriptions sub ON sub.user_id=? AND sub.feed_key=f.key AND sub.deleted=0
          LEFT JOIN episode_state s ON s.user_id=? AND s.feed_key=f.key AND s.guid=e.guid WHERE e.id<>?`, u, u, exclude);
        const id = pickShuffle(cands.map((c) => ({ item: c.id as number, lastPlayedAt: c.last_played_at ?? null })), Date.now(), Math.random());
        return { episode: id == null ? null : ep(db.get(`${EP} WHERE e.id=?`, u, id)!) };
      });

      // 0.10.0: play history (scroll up on Up Next). Most recently played first; what is in the queue is left out.
      a.get("/api/v1/history", async (req) => {
        const u = P(req).userId, limit = Math.min(Math.max(Number((req.query as any).limit) || 50, 1), 200);
        return {
          episodes: db.all(`${EP} WHERE s.last_played_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM queue_items q WHERE q.user_id=s.user_id AND q.feed_key=s.feed_key AND q.guid=s.guid AND q.deleted=0)
            ORDER BY s.last_played_at DESC, e.id DESC LIMIT ?`, u, limit).map(ep),
        };
      });
      a.get("/api/v1/latest", async (req) => {
        const p = P(req), s = sync.latest(p.userId);
        if (!s) return { latest: null };
        const e = db.get(`${EP} WHERE f.key=? AND e.guid=?`, p.userId, s.feed_key, s.guid);
        return { latest: e ? { episode: ep(e), deviceId: s.position_device, deviceName: s.dname, at: s.position_at, mine: s.position_device === p.deviceId } : null };
      });

      // Feature 6: personal rating of a podcast (1, -1, 0 = none); kept after unsubscribing.
      a.put("/api/v1/podcasts/:id/rating", async (req) => {
        const p = P(req), f = feedOf(p.userId, num((req.params as any).id)), r = (req.body as any)?.rating;
        if (r !== 1 && r !== -1 && r !== 0) throw new AuthError(400, "bad_request", "rating must be 1, -1 or 0");
        sync.push(p.userId, p.deviceId, { ratings: [{ feedUrl: f.url, rating: r, changedAt: Date.now() }] });
        return { rating: sync.rating(p.userId, f.key) };
      });

      // 26.12.1: search across the library (titles, show names, show notes, cached transcripts) of the user's shows.
      a.get("/api/v1/library/search", async (req) => {
        const u = P(req).userId, raw = String((req.query as any).q ?? "").slice(0, 200), t = searchTerm(raw);
        if (!t) return { hits: [] };
        const mine = `JOIN subscriptions sub ON sub.user_id=? AND sub.feed_key=f.key AND sub.deleted=0`;
        const hits: Hit[] = [], seen = new Set<number>(), perShow = new Map<number, number>();
        for (const r of db.all(`SELECT e.id, e.title, e.pub_date, e.feed_id, f.title ftitle FROM episodes e JOIN feeds f ON f.id=e.feed_id ${mine} ORDER BY e.pub_date DESC`, u)) {
          if (searchMatches(r.title ?? "", t)) { hits.push({ episodeId: r.id, kind: "title", snippet: r.title, atMs: null, pubDate: r.pub_date ?? null }); seen.add(r.id); }
          else if (searchMatches(r.ftitle ?? "", t) && (perShow.get(r.feed_id) ?? 0) < 5) {
            perShow.set(r.feed_id, (perShow.get(r.feed_id) ?? 0) + 1);
            hits.push({ episodeId: r.id, kind: "show", snippet: r.ftitle, atMs: null, pubDate: r.pub_date ?? null }); seen.add(r.id);
          }
        }
        const like = `%${raw.trim().replace(/[\\%_]/g, (c) => "\\" + c)}%`; // %, _ and \ are searched as themselves
        for (const r of db.all(`SELECT e.id, e.description, e.pub_date FROM episodes e JOIN feeds f ON f.id=e.feed_id ${mine} WHERE e.description LIKE ? ESCAPE '\\' ORDER BY e.pub_date DESC LIMIT 300`, u, like)) {
          if (hits.length >= MAX_HITS) break; // notes rank below titles: later ones can't make the list (stripping is the slow part)
          const s = seen.has(r.id) ? null : notesSnippet(r.description, t);
          if (s) { hits.push({ episodeId: r.id, kind: "notes", snippet: s, atMs: null, pubDate: r.pub_date ?? null }); seen.add(r.id); }
        }
        if (hits.length < MAX_HITS) for (const r of db.all(`SELECT e.id, e.transcript, e.pub_date FROM episodes e JOIN feeds f ON f.id=e.feed_id ${mine} WHERE e.transcript LIKE ? ESCAPE '\\' ORDER BY e.pub_date DESC LIMIT 300`, u, like)) {
          try { hits.push(...transcriptHits(JSON.parse(r.transcript), r.id, r.pub_date ?? null, t)); } catch { /* a broken cache entry */ }
        }
        const top = orderHits(hits).slice(0, MAX_HITS);
        const rows = new Map<number, Row>();
        const want = [...new Set(top.map((h) => h.episodeId))];
        for (let i = 0; i < want.length; i += 500) {
          const chunk = want.slice(i, i + 500);
          for (const r of db.all(`${EP} WHERE e.id IN (${chunk.map(() => "?").join(",")})`, u, ...chunk)) rows.set(r.id, r);
        }
        return { hits: top.filter((h) => rows.has(h.episodeId)).map((h) => ({ kind: h.kind, snippet: h.snippet, atMs: h.atMs, episode: ep(rows.get(h.episodeId)!) })) };
      });

      // 26.12.1: bookmarks (a position with an optional note), the same records the apps sync.
      const bookmarkOutWeb = (u: number, b: Row) => {
        const e = db.get(`${EP} WHERE f.key=? AND e.guid=?`, u, b.feed_key, b.guid);
        return { id: b.id, positionMs: b.position_ms, note: b.note, createdAt: b.created_at, title: e?.title ?? b.title ?? null, episode: e ? ep(e) : null };
      };
      const bookmarkRow = (u: number, id: string) => {
        const b = db.get("SELECT * FROM bookmarks WHERE user_id=? AND id=? AND deleted=0", u, id);
        if (!b) throw new AuthError(404, "not_found", "Bookmark not found");
        return b;
      };
      const noteOf = (v: unknown) => {
        if (v == null) return "";
        if (typeof v !== "string" || v.length > MAX_BOOKMARK_NOTE) throw new AuthError(400, "bad_request", `note must be text (max ${MAX_BOOKMARK_NOTE} characters)`);
        return v;
      };
      a.get("/api/v1/bookmarks", async (req) => {
        const u = P(req).userId, q = Number((req.query as any).episode);
        if (q) {
          const e = episodeOf(u, q);
          return { bookmarks: sync.bookmarks(u, { feedKey: e.feed_key, guid: e.guid }).map((b) => bookmarkOutWeb(u, b)) };
        }
        return { bookmarks: sync.bookmarks(u).map((b) => bookmarkOutWeb(u, b)) };
      });
      a.post("/api/v1/episodes/:id/bookmarks", async (req) => {
        const p = P(req), b = (req.body ?? {}) as any, e = episodeOf(p.userId, num((req.params as any).id));
        const position = Number(b.positionMs);
        if (typeof b.positionMs !== "number" || !Number.isFinite(position) || position < 0) throw new AuthError(400, "bad_request", "positionMs must be a number >= 0");
        const id = randomUUID(), now = Date.now();
        sync.push(p.userId, p.deviceId, { bookmarks: [{ ...ref(e), id, positionMs: Math.round(position), note: noteOf(b.note), createdAt: now, changedAt: now }] });
        return { bookmark: bookmarkOutWeb(p.userId, bookmarkRow(p.userId, id)) };
      });
      a.put("/api/v1/bookmarks/:id", async (req) => {
        const p = P(req), cur = bookmarkRow(p.userId, String((req.params as any).id)), note = noteOf((req.body as any)?.note);
        sync.push(p.userId, p.deviceId, { bookmarks: [{ id: cur.id, feedUrl: cur.feed_url, guid: cur.guid, positionMs: cur.position_ms, note, changedAt: Math.max(Date.now(), cur.changed_at + 1) }] });
        return { bookmark: bookmarkOutWeb(p.userId, bookmarkRow(p.userId, cur.id)) };
      });
      a.delete("/api/v1/bookmarks/:id", async (req) => {
        const p = P(req), cur = bookmarkRow(p.userId, String((req.params as any).id));
        sync.push(p.userId, p.deviceId, { bookmarks: [{ id: cur.id, feedUrl: cur.feed_url, guid: cur.guid, positionMs: cur.position_ms, deleted: true, changedAt: Math.max(Date.now(), cur.changed_at + 1) }] });
        return { deleted: true };
      });

      // ---- settings that follow the user (0.10.0)
      // 0.13.0 playlists (made in the apps; the same rules applied to the server's library).
      a.get("/api/v1/playlists", async (req) => ({ playlists: playlistsFrom(sync.settings(P(req).userId)) }));
      a.get("/api/v1/playlists/:id", async (req) => {
        const u = P(req).userId, id = String((req.params as any).id);
        const pl = playlistsFrom(sync.settings(u)).find((x) => x.id === id);
        if (!pl) throw new AuthError(404, "not_found", "Playlist not found");
        const cands = db.all(`SELECT e.id, f.url feed_url, s.played, e.duration_ms, s.duration_ms s_duration, e.pub_date, e.mime, e.audio_url
          FROM episodes e JOIN feeds f ON f.id=e.feed_id JOIN subscriptions sub ON sub.user_id=? AND sub.feed_key=f.key AND sub.deleted=0
          LEFT JOIN episode_state s ON s.user_id=sub.user_id AND s.feed_key=f.key AND s.guid=e.guid`, u)
          .map((r) => ({ id: r.id, feedUrl: r.feed_url, played: !!r.played, durationMs: r.duration_ms ?? r.s_duration ?? null, pubDate: r.pub_date ?? null, mime: r.mime ?? null, audioUrl: r.audio_url ?? "" }));
        const ids = selectPlaylist(pl, cands, Date.now()).map((c) => c.id);
        const rows = new Map<number, Row>();
        for (let i = 0; i < ids.length; i += 500) {
          const chunk = ids.slice(i, i + 500);
          for (const r of db.all(`${EP} WHERE e.id IN (${chunk.map(() => "?").join(",")})`, u, ...chunk)) rows.set(r.id, r);
        }
        return { playlist: pl, episodes: ids.map((x) => rows.get(x)).filter(Boolean).map((r) => ep(r!)) };
      });
      a.get("/api/v1/settings", async (req) => ({ settings: sync.settings(P(req).userId).map(settingOut) }));
      a.put("/api/v1/settings", async (req) => {
        const p = P(req), b = (req.body ?? {}) as any;
        if (typeof b.values !== "object" || !b.values || Array.isArray(b.values)) throw new AuthError(400, "bad_request", "values must be an object of key: value");
        const changedAt = Date.now();
        const res = sync.push(p.userId, p.deviceId, { settings: Object.entries(b.values).map(([key, value]) => ({ key, value, changedAt })) });
        return { rev: res.rev, changed: res.settings, settings: sync.settings(p.userId).map(settingOut) };
      });

      // ---- subscriptions
      const subscribe = async (p: Principal, raw: string) => {
        const url = normalizeFeedUrl(raw);
        if (!url) throw new AuthError(400, "bad_url", "Invalid feed URL");
        const already = db.get("SELECT 1 FROM subscriptions WHERE user_id=? AND feed_key=? AND deleted=0", p.userId, feedKey(url));
        const f = await feeds.addFeed(url);
        if (!already) sync.push(p.userId, p.deviceId, { subscriptions: [{ feedUrl: url, title: f.title, deleted: false, changedAt: Date.now() }] });
        return { id: f.id as number, title: f.title as string, already: !!already };
      };
      a.post("/api/v1/subscriptions", async (req) => {
        const u = (req.body as any)?.url;
        if (typeof u !== "string" || u.length > 4096) throw new AuthError(400, "bad_url", "Invalid feed URL");
        return subscribe(P(req), u);
      });
      a.delete("/api/v1/subscriptions/:id", async (req) => {
        const p = P(req), f = feedOf(p.userId, num((req.params as any).id));
        return { rev: sync.push(p.userId, p.deviceId, { subscriptions: [{ feedUrl: f.url, deleted: true, changedAt: Date.now() }] }).rev };
      });
      a.patch("/api/v1/subscriptions/:id", async (req) => {
        const p = P(req), f = feedOf(p.userId, num((req.params as any).id));
        sync.push(p.userId, p.deviceId, { subscriptions: [{ feedUrl: f.url, settings: cleanSettings((req.body ?? {}) as any), settingsChangedAt: Date.now() }] });
        const s = db.get("SELECT * FROM subscriptions WHERE user_id=? AND feed_key=?", p.userId, f.key)!;
        return { ...subOut(s), settings: settingsForBrowser(s.settings) };
      });
      /**
       * 0.11.1 F3: attach ({url}), replace ({url}) or remove ({url: null}) the show's private feed. The address is checked by reading
       * it once (so a typo is caught now, not at the next refresh) and is then only ever sent to the person's apps, through sync.
       */
      a.put("/api/v1/subscriptions/:id/private-feed", async (req) => {
        const p = P(req), f = feedOf(p.userId, num((req.params as any).id));
        const raw = (req.body as any)?.url;
        const url = cleanPrivateFeed(raw, f.url);
        if (url === undefined) throw new AuthError(400, "bad_url", "That isn't a feed address (http or https), or it is the podcast's public feed");
        if (url !== null) {
          try { await feeds.fetchParsed(url, null, null, true); }
          catch (e: any) { throw new AuthError(422, "feed_unreadable", `Couldn't read that feed: ${e instanceof FeedParseError ? "it isn't a podcast feed" : e.message}`); }
        }
        sync.push(p.userId, p.deviceId, { subscriptions: [{ feedUrl: f.url, settings: { privateFeed: url }, settingsChangedAt: Date.now() }] });
        dropOrphanPrivateFeeds(db);
        if (url) { const row = db.get("SELECT id FROM feeds WHERE key=?", privateKey(url)); if (row) await feeds.refreshFeed(row.id, true); }
        return { privateFeed: privateFeedOut(url) };
      });
      /**
       * 0.11.4: attach ({url, mode?}), replace, remove ({url: null}) the show's bootleg feed, or change only its mode ({mode}).
       * Same checks and secrecy as the private feed; a new one starts in "monitor" unless a mode is given.
       */
      a.put("/api/v1/subscriptions/:id/bootleg-feed", async (req) => {
        const p = P(req), f = feedOf(p.userId, num((req.params as any).id));
        const body = (req.body as any) ?? {};
        const cur = JSON.parse(f.settings);
        const mode = body.mode === undefined ? undefined : body.mode === "monitor" || body.mode === "listen" ? body.mode : null;
        if (mode === null) throw new AuthError(400, "bad_request", "mode must be monitor or listen");
        let settings: Record<string, unknown>;
        if (!("url" in body)) {
          if (typeof cur.bootlegFeed !== "string") throw new AuthError(409, "no_bootleg_feed", "This podcast has no bootleg feed");
          settings = { bootlegMode: mode ?? (cur.bootlegMode === "listen" ? "listen" : "monitor") };
        } else {
          const url = cleanPrivateFeed(body.url, f.url);
          if (url === undefined || (url !== null && url === cur.privateFeed)) throw new AuthError(400, "bad_url", "That isn't a feed address (http or https), or it is already one of this podcast's feeds");
          if (url !== null) {
            try { await feeds.fetchParsed(url, null, null, true); }
            catch (e: any) { throw new AuthError(422, "feed_unreadable", `Couldn't read that feed: ${e instanceof FeedParseError ? "it isn't a podcast feed" : e.message}`); }
          }
          settings = url === null ? { bootlegFeed: null, bootlegMode: null } : { bootlegFeed: url, bootlegMode: mode ?? (cur.bootlegMode === "listen" ? "listen" : "monitor") };
        }
        sync.push(p.userId, p.deviceId, { subscriptions: [{ feedUrl: f.url, settings, settingsChangedAt: Date.now() }] });
        dropOrphanPrivateFeeds(db);
        const url = "bootlegFeed" in settings ? settings.bootlegFeed : cur.bootlegFeed;
        if (typeof url === "string" && "bootlegFeed" in settings) { const row = db.get("SELECT id FROM feeds WHERE key=?", privateKey(url)); if (row) await feeds.refreshFeed(row.id, true); }
        const after = db.get("SELECT settings FROM subscriptions WHERE user_id=? AND feed_key=?", p.userId, f.key)!;
        return { bootlegFeed: bootlegFeedOut(JSON.parse(after.settings)) };
      });
      /** 0.11.4: the show's bootleg episodes that have no edited version yet (empty without a bootleg feed). */
      a.get("/api/v1/podcasts/:id/bootleg", async (req) => {
        const u = P(req).userId, f = feedOf(u, num((req.params as any).id));
        return { bootlegFeed: bootlegFeedOut(JSON.parse(f.settings)), episodes: bootlegRowOf(u, f.key) ? showEpisodes(u, f).filter((e) => e.bootleg).map(ep) : [] };
      });
      const refreshSem = new Semaphore(2);
      a.post("/api/v1/refresh", async (req) => {
        const p = P(req), id = (req.body as any)?.podcastId;
        if (id) {
          const f = feedOf(p.userId, num(id));
          const err = await feeds.refreshFeed(f.id, true);
          // 0.11.1 F3: and its private feed (a problem there is reported without the address).
          const pr = privateRowOf(p.userId, f.key);
          const perr = pr ? await feeds.refreshFeed(pr.id, true) : null;
          // 0.11.4: and its bootleg feed.
          const br = bootlegRowOf(p.userId, f.key);
          const berr = br ? await feeds.refreshFeed(br.id, true) : null;
          return { error: err ?? (perr ? `Private feed: ${perr}` : berr ? `Bootleg feed: ${berr}` : null) };
        }
        await refreshSem.run(() => feeds.refreshAll(60_000, p.userId));
        return { error: null };
      });
      a.get("/api/v1/search", async (req) => {
        const q = String((req.query as any).q ?? "").trim().slice(0, 200);
        if (!q) return { results: [] };
        const u = new URL("https://itunes.apple.com/search");
        u.search = new URLSearchParams({ media: "podcast", entity: "podcast", limit: "30", term: q }).toString();
        const r = await safeFetch(u.toString(), { maxBytes: 4 * 1024 * 1024, timeoutMs: 15_000 });
        if (r.status !== 200) throw new FetchError("http", `Search failed (HTTP ${r.status})`);
        const list = JSON.parse(r.bytes.toString("utf8")).results ?? [];
        return { results: uniqueFeeds(list.filter((x: any) => httpUrl(x.feedUrl))).map((x: any) => ({ title: x.collectionName ?? x.trackName, author: x.artistName, feedUrl: x.feedUrl, image: artUrl(x.artworkUrl100), genre: x.primaryGenreName })) };
      });

      // ---- import / export
      a.addContentTypeParser(["text/xml", "application/xml", "text/x-opml", "text/plain", "application/octet-stream"], { parseAs: "string", bodyLimit: 32 * 1024 * 1024 }, (_q, body, done) => done(null, body));
      a.get("/api/v1/export/opml", async (req, reply) => {
        const rows = db.all("SELECT s.feed_url, COALESCE(f.title,s.title,s.feed_url) t, f.link FROM subscriptions s LEFT JOIN feeds f ON f.key=s.feed_key WHERE s.user_id=? AND s.deleted=0 ORDER BY t COLLATE NOCASE", P(req).userId);
        reply.header("content-type", "text/x-opml; charset=utf-8").header("content-disposition", 'attachment; filename="patchcast-subscriptions.opml"');
        return writeOpml(rows.map((r) => ({ title: r.t, url: r.feed_url, link: r.link })));
      });
      a.post("/api/v1/import/opml", { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
        const p = P(req);
        if (typeof req.body !== "string") throw new AuthError(400, "bad_request", "Send the OPML file as text/xml");
        const seen = new Set<string>();
        const items = parseOpml(req.body).filter((i) => { const n = normalizeFeedUrl(i.url); const k = n && feedKey(n); return k && !seen.has(k) && seen.add(k); });
        if (!items.length) throw new AuthError(422, "bad_opml", "No podcasts found in that file");
        let imported = 0, already = 0;
        const failed: { title: string; reason: string }[] = [];
        await Promise.all(items.map(async (i) => {
          try { (await subscribe(p, i.url)).already ? already++ : imported++; }
          catch (e: any) { failed.push({ title: i.title ?? i.url, reason: e.message }); }
        }));
        return { imported, already, failed };
      });
      a.get("/api/v1/export/history", async (req, reply) => {
        const u = P(req).userId;
        const pods = db.all("SELECT * FROM subscriptions WHERE user_id=? AND deleted=0", u).map((s) => {
          const c = JSON.parse(s.settings);
          return { feedUrl: s.feed_url, title: s.title, priority: c.priority, autoQueue: c.autoQueue ?? undefined, playbackSpeed: c.speed ?? undefined };
        });
        const eps = db.all("SELECT * FROM episode_state WHERE user_id=? AND (played=1 OR position_ms>0)", u).map((e) => ({
          feedUrl: e.feed_url, guid: e.guid, enclosureUrl: e.enclosure_url ?? undefined, title: e.title ?? undefined, pubDate: e.pub_date ?? undefined,
          played: !!e.played, positionMs: e.position_ms, playedAt: e.completed_at ?? undefined, lastPlayedAt: e.last_played_at ?? undefined,
        }));
        reply.header("content-disposition", 'attachment; filename="patchcast-history.json"');
        return { format: "patchcast-history", version: 1, exportedAt: new Date().toISOString(), podcasts: pods, episodes: eps };
      });
      a.post("/api/v1/import/history", { bodyLimit: 32 * 1024 * 1024 }, async (req) => {
        const p = P(req), h = req.body as any;
        if (h?.format !== "patchcast-history") throw new AuthError(422, "bad_history", "Not a Patchcast history file");
        if (h.version !== 1) throw new AuthError(422, "bad_history", `Unsupported history version ${h.version}`);
        const pods: any[] = Array.isArray(h.podcasts) ? h.podcasts : [], eps: any[] = Array.isArray(h.episodes) ? h.episodes : [];
        const exported = Date.parse(h.exportedAt) || 0;
        const subs = pods.filter((x) => typeof x?.feedUrl === "string" && normalizeFeedUrl(x.feedUrl)).map((x) => ({
          feedUrl: x.feedUrl, title: x.title, deleted: false, changedAt: Date.now(), settingsChangedAt: exported,
          settings: { ...(x.priority != null ? { priority: x.priority } : {}), ...(x.autoQueue != null ? { autoQueue: x.autoQueue } : {}), ...(x.playbackSpeed != null ? { speed: Math.round(x.playbackSpeed * 100) / 100 } : {}) },
        }));
        const before = new Set(db.all("SELECT feed_key FROM subscriptions WHERE user_id=? AND deleted=0", p.userId).map((s) => s.feed_key));
        let applied = 0, bad = 0;
        for (let i = 0; i < subs.length; i += 1000) sync.push(p.userId, p.deviceId, { subscriptions: subs.slice(i, i + 1000) });
        for (let i = 0; i < eps.length; i += 1000) {
          const batch = eps.slice(i, i + 1000).flatMap((e): EpisodeChange[] => {
            if (typeof e?.feedUrl !== "string" || (!e.guid && !e.enclosureUrl)) { bad++; return []; }
            const t = e.lastPlayedAt ?? e.playedAt ?? 0;
            return [{ ...e, played: e.played === true ? true : undefined, playedChangedAt: e.playedAt ?? t, completedAt: e.playedAt ?? null, positionMs: e.played ? undefined : e.positionMs, positionChangedAt: t }];
          });
          applied += sync.push(p.userId, p.deviceId, { episodes: batch }).episodes;
        }
        const added = subs.filter((s) => !before.has(feedKey(s.feedUrl)));
        for (const s of added) { const f = db.get("SELECT id FROM feeds WHERE key=? AND fetched_at IS NULL", feedKey(normalizeFeedUrl(s.feedUrl)!)); if (f) void feeds.refreshFeed(f.id); }
        return { podcasts: subs.length, subscribed: added.length, episodes: eps.length, applied, skipped: bad };
      });

      // ---- media
      const sendFile = (reply: FastifyReply, f: { path: string; mime: string } | null) => {
        if (!f) return reply.code(404).header("cache-control", "private, max-age=300").send({ error: "not_found", message: "No image" });
        return reply.header("content-type", f.mime).header("cache-control", "private, max-age=604800").header("content-length", statSync(f.path).size).send(createReadStream(f.path));
      };
      a.get("/api/v1/art/:sig/:url", { logLevel: "warn" }, async (req, reply) => {
        const { sig, url } = req.params as any;
        const u = Buffer.from(url, "base64url").toString("utf8");
        if (!auth.verifySig("art:" + u, sig)) throw new AuthError(403, "bad_signature", "Bad signature");
        return sendFile(reply, await feeds.art(u));
      });
      a.get("/api/v1/chapter-art/:name", { logLevel: "warn" }, async (req, reply) => {
        const name = (req.params as any).name as string;
        const id = Number(/^(\d+)-/.exec(name)?.[1]);
        if (id) episodeOf(P(req).userId, id);
        return sendFile(reply, feeds.chapterFile(name));
      });

      // 26.12.4: MCP (docs/MCP.md). Off unless MCP_ENABLED; device tokens only; JSON replies, no sessions, no server-initiated stream.
      if (config.mcpEnabled) {
        const mcp = createMcp({ version: config.version, db, auto: autoContent, feeds, queue: (u) => sync.queue(u), episodeOf,
          audioUrl: (id) => `${config.publicUrl ?? ""}${base}${audioProxy(id).slice(base.length)}`, now: o.now });
        a.post("/mcp", { bodyLimit: 10 * 1024 * 1024 }, async (req, reply) => {
          const p = P(req);
          if (p.via !== "token") throw new AuthError(403, "forbidden", "MCP needs a device token, not a browser session");
          if (req.headers.origin) sameOrigin(req); // DNS-rebinding guard from the MCP transport spec
          const out = await mcp(p.userId, req.body);
          return out === null ? reply.code(202).send() : out;
        });
        a.get("/mcp", async (_req, reply) => reply.code(405).header("allow", "POST").send({ error: "method_not_allowed", message: "POST JSON-RPC messages to this address" }));
      }
      /** Range-proxy fallback: streams bytes straight through, never stored. Only for episodes the user can see. */
      a.get("/api/v1/audio/:id", async (req, reply) => {
        const p = P(req), e = episodeOf(p.userId, num((req.params as any).id));
        if ((audioSlots.get(p.userId) ?? 0) >= 4) throw new AuthError(429, "busy", "Too many proxied streams");
        const range = req.headers.range;
        if (range && !/^bytes=\d*-\d*$/.test(range)) throw new AuthError(416, "bad_range", "Unsupported range");
        audioSlots.set(p.userId, (audioSlots.get(p.userId) ?? 0) + 1);
        const release = once(() => audioSlots.set(p.userId, Math.max(0, (audioSlots.get(p.userId) ?? 1) - 1)));
        const abort = new AbortController();
        req.raw.socket.once("close", () => abort.abort());
        try {
          const up = await safeOpen(e.audio_url, { timeoutMs: 30_000, allowHosts: config.ssrfAllowHosts, signal: abort.signal,
            headers: { "user-agent": USER_AGENT, "accept-encoding": "identity", ...(range ? { range } : {}) } });
          const type = String(up.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
          const okType = /^(audio|video)\//.test(type) || ["application/octet-stream", "binary/octet-stream", "application/ogg", "", "application/x-mpegurl"].includes(type);
          const len = Number(up.headers["content-length"] ?? 0);
          if (![200, 206, 416].includes(up.status) || !okType || len > 4 * 1024 ** 3) {
            up.body.destroy();
            throw new FetchError("http", `Audio host answered HTTP ${up.status}${okType ? "" : ` (${type})`}`, up.status);
          }
          const idle = setTimeout(() => up.body.destroy(), 120_000), total = setTimeout(() => up.body.destroy(), 6 * 3600_000);
          let sent = 0;
          up.body.on("data", (c: Buffer) => { idle.refresh(); sent += c.length; if (sent > 4 * 1024 ** 3) up.body.destroy(); });
          const done = () => { clearTimeout(idle); clearTimeout(total); release(); };
          up.body.on("close", done); up.body.on("error", done);
          reply.raw.on("close", () => up.body.destroy());
          reply.code(up.status);
          for (const h of ["content-length", "content-range", "accept-ranges", "last-modified", "etag"]) if (up.headers[h]) reply.header(h, up.headers[h]);
          reply.header("content-type", /^(audio|video)\//.test(type) ? type : /^(audio|video)\//.test(e.mime ?? "") ? e.mime : "audio/mpeg").header("cache-control", "private, no-store");
          return reply.send(up.body);
        } catch (err) { release(); throw err; }
      });
    });

    // ---------------------------------------------------------- web client
    const webDir = o.webDir;
    if (webDir && existsSync(webDir)) {
      const types: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".html": "text/html", ".webmanifest": "application/manifest+json", ".ico": "image/x-icon" };
      const html = readFileSync(join(webDir, "index.html"), "utf8").replaceAll("__BASE__", base).replaceAll("__VERSION__", config.version);
      const index = (reply: FastifyReply) => reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-cache").send(html);
      r.get("/", async (req, reply) => (base && !req.url.split("?")[0].endsWith("/") ? reply.redirect(`${base}/`, 308) : index(reply)));
      r.get("/manifest.webmanifest", async (_q, reply) => reply.header("content-type", types[".webmanifest"]).header("cache-control", "no-cache").send({
        name: "Patchcast", short_name: "Patchcast", id: `${base}/`, start_url: `${base}/`, scope: `${base}/`, display: "standalone", background_color: "#141218", theme_color: "#2B1A4F",
        description: "Podcasts, in sync with your phone.",
        icons: [192, 512].flatMap((s) => [{ src: `${base}/icon-${s}.png`, sizes: `${s}x${s}`, type: "image/png" }, { src: `${base}/icon-maskable-${s}.png`, sizes: `${s}x${s}`, type: "image/png", purpose: "maskable" }])
          .concat([{ src: `${base}/icon.svg`, sizes: "any", type: "image/svg+xml" }] as any),
      }));
      r.get("/*", async (req, reply) => {
        const rel = decodeURIComponent((req.params as any)["*"]);
        if (/^(api|auth)\//.test(rel)) return reply.code(404).send({ error: "not_found", message: "Not found" });
        const path = normalize(join(webDir, rel));
        if (path.startsWith(webDir + sep) && !rel.includes("\0") && existsSync(path) && statSync(path).isFile() && !path.endsWith("index.html")) {
          return reply.header("content-type", (types[extname(path)] ?? "application/octet-stream") + (/\.(js|css|svg)$/.test(path) ? "; charset=utf-8" : ""))
            .header("cache-control", "no-cache").send(readFileSync(path));
        }
        if (extname(rel)) return reply.code(404).send({ error: "not_found", message: "Not found" });
        return index(reply); // client-side routes
      });
    }
  }, { prefix: base });
  if (base) app.get("/healthz", { logLevel: "silent" }, async () => ({ ok: true })); // container healthcheck path is prefix-independent

  app.addHook("preClose", async () => { feeds.close(); events.close(); });
  // Feature 7: check every minute for nearly finished episodes nobody resumed.
  const autoFinish = setInterval(() => { try { const n = sync.autoFinish(); if (n) app.log.info({ n }, "marked nearly finished, abandoned episodes as played"); } catch (e: any) { app.log.error({ err: String(e?.message) }, "auto-finish failed"); } }, 60_000);
  autoFinish.unref();
  // 26.12.4: unplayed automatic items past the new-episode timeout leave Up Next (hourly; the apps do the same when open).
  const expiry = setInterval(() => { try { const n = serverQueue.expireAll(); if (n) app.log.info({ n }, "server removed expired new episodes from Up Next"); } catch (e: any) { app.log.error({ err: String(e?.message) }, "expiry failed"); } }, 3_600_000);
  expiry.unref();
  app.addHook("onClose", async () => { clearInterval(autoFinish); clearInterval(expiry); db.close(); });

  return { app, db, auth, sync, feeds, events, serverQueue };
}

function once(fn: () => void) { let done = false; return () => { if (!done) { done = true; fn(); } }; }

/** Show notes: safe subset of HTML, no images/styles/scripts, links open in a new tab. Plain text keeps its line breaks. */
export function notes(html: string | null): string {
  if (!html) return "";
  const isHtml = /<\s*[a-zA-Z][^>]*>/.test(html);
  const src = isHtml ? html : html.replace(/&(?!#?\w+;)/g, "&amp;").replace(/</g, "&lt;").replace(/(https?:\/\/[^\s<>"]+)/g, '<a href="$1">$1</a>').replace(/\r?\n/g, "<br>");
  return sanitizeHtml(src, {
    allowedTags: ["p", "br", "a", "b", "strong", "i", "em", "u", "s", "ul", "ol", "li", "blockquote", "code", "pre", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "span", "div", "sub", "sup", "table", "thead", "tbody", "tr", "td", "th"],
    allowedAttributes: { a: ["href", "target", "rel"] },
    allowedSchemes: ["http", "https", "mailto"],
    allowProtocolRelative: false,
    transformTags: {
      a: (_t, at) => ({ tagName: "a", attribs: { ...(at.href ? { href: at.href } : {}), target: "_blank", rel: "noopener noreferrer nofollow" } }),
      h1: "h3", h2: "h3",
    },
  });
}
export { stripTags };
