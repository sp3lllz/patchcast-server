import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { Browser, serve, withAdmin, type Ctx } from "./helpers.ts";
import { matchPerson, normHref, normName, peopleIndex, personShows, summary, type PeopleSource } from "../src/people.ts";

// 0.11.4 item 1. Same cases as PatchcastCore PeopleTests and Android PeopleTest.
const marco = { name: "Marco Arment", img: "https://example.com/marco.jpg", href: "https://marco.org/" };
const P = (name: string, o: { role?: string; img?: string; href?: string } = {}) => ({ name, role: o.role ?? "host", img: o.img ?? null, href: o.href ?? null });
const library: PeopleSource[] = [
  { podcastId: 1, title: "Accidental Tech Podcast", image: null, persons: [marco, P("Casey Liss")], episodePersons: [] },
  { podcastId: 2, title: "Under the Radar", image: null, persons: [P("marco  arment", { img: "https://example.com/other.jpg", href: "http://www.Marco.org" })], episodePersons: [] },
  { podcastId: 3, title: "Another Show", image: null, persons: [P("Someone Else")], episodePersons: [
    [P("Marco Arment", { role: "guest", img: "https://example.com/marco.jpg" })],
    [P("Marco Arment", { role: "guest", img: "https://example.com/marco.jpg" }), P("X")],
    [P("Nobody")]] },
  { podcastId: 4, title: "a Name-only Show", image: null, persons: [P("Marco Arment")], episodePersons: [] },
  { podcastId: 5, title: "Different Marco", image: null, persons: [P("Marco Arment", { href: "https://another-marco.example.com" })], episodePersons: [] },
  { podcastId: 6, title: "Unrelated", image: null, persons: [P("Ann")], episodePersons: [] },
];

describe("people (0.11.4)", () => {
  test("normalising", () => {
    assert.equal(normHref("https://www.Marco.org/"), "marco.org");
    assert.equal(normHref("http://marco.org/about/#top"), "marco.org/about");
    assert.equal(normHref("  "), null);
    assert.equal(normHref(null), null);
    assert.equal(normName("  Marco\tARMENT "), "marco arment");
  });

  test("matching", () => {
    assert.equal(matchPerson(marco, P("M.A.", { href: "https://marco.org" })), "same");
    assert.equal(matchPerson(marco, P("Marco Arment", { img: "https://example.com/marco.jpg" })), "same");
    assert.equal(matchPerson(marco, P("Marco Arment")), "maybe");
    assert.equal(matchPerson(marco, P("Marco Arment", { img: "https://example.com/marco.jpg", href: "https://x.example.com" })), "maybe");
    assert.equal(matchPerson(marco, P("Casey Liss")), null);
  });

  test("page", () => {
    const shows = personShows(marco, library);
    assert.deepEqual(shows.map((s) => s.podcastId), [1, 2, 3, 4, 5]);
    assert.deepEqual(shows.map((s) => s.match), ["same", "same", "same", "maybe", "maybe"]);
    assert.deepEqual([shows[0].roles, shows[0].episodeCount], [["Host"], 0]);
    assert.deepEqual([shows[2].roles, shows[2].episodeCount], [[], 2]);
    assert.equal(shows[0].summary, "Host");
    assert.equal(shows[2].summary, "In 2 episodes");
    assert.equal(summary(["Host"], 1), "Host");
    assert.deepEqual(personShows(P("Zed"), library), []);
    const fromFour = personShows(P("Marco Arment"), library, 4);
    assert.deepEqual(fromFour.map((s) => s.podcastId), [4, 1, 5, 2, 3]);
    assert.deepEqual(fromFour.map((s) => s.match), ["same", "maybe", "maybe", "maybe", "maybe"]);
  });

  test("index: one entry per page / name + picture, name-only kept apart, most shows first", () => {
    const idx = peopleIndex(library);
    assert.deepEqual(idx[0], { name: "Marco Arment", role: "host", img: "https://example.com/marco.jpg", href: "https://marco.org/", shows: 2 });
    assert.equal(idx.filter((p) => normName(p.name) === "marco arment").length, 4); // marco.org, name+picture, name only, another page
  });

  describe("API", () => {
    let ctx: Ctx, host: Awaited<ReturnType<typeof serve>>;
    const feed = (title: string, people: string, item = "") => `<rss xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>${title}</title>${people}
      <item><guid>${title}-1</guid><title>One</title>${item}<enclosure url="https://example.com/${title}.mp3" type="audio/mpeg"/></item></channel></rss>`;
    const feeds: Record<string, string> = {
      "/a": feed("Alpha", `<podcast:person role="host" href="https://ada.example.com/">Ada Host</podcast:person><podcast:person>Ben Cohost</podcast:person>`,
        `<podcast:person role="guest">Gus Guest</podcast:person>`),
      "/b": feed("Beta", `<podcast:person role="host" href="http://www.ada.example.com">Ada Host</podcast:person>`, `<podcast:person role="guest">Ben Cohost</podcast:person>`),
    };
    before(async () => {
      host = await serve((req, res) => {
        const f = feeds[req.url ?? ""];
        if (f) { res.setHeader("content-type", "application/rss+xml"); res.end(f); } else { res.statusCode = 404; res.end(); }
      });
      ctx = await withAdmin({ SSRF_ALLOW_HOSTS: host.host });
    });
    after(async () => { await ctx.stop(); await host.close(); });

    test("person page and index from the user's own library; needs sign-in; bad input refused", async () => {
      const b = new Browser(ctx); await b.login();
      const a = (await b.req("POST", "/api/v1/subscriptions", { url: `${host.url}/a` })).json;
      await b.req("POST", "/api/v1/subscriptions", { url: `${host.url}/b` });
      const pod = (await b.req("GET", `/api/v1/podcasts/${a.id}`)).json;
      const ada = pod.persons.find((p: any) => p.name === "Ada Host");
      assert.equal(ada.imgUrl, null);
      const q = (p: any, from: number) => `/api/v1/people/shows?name=${encodeURIComponent(p.name)}&role=${p.role}&from=${from}` +
        (p.href ? `&href=${encodeURIComponent(p.href)}` : "") + (p.imgUrl ? `&img=${encodeURIComponent(p.imgUrl)}` : "");
      const page = (await b.req("GET", q(ada, a.id))).json;
      assert.deepEqual(page.shows.map((s: any) => `${s.title}/${s.match}/${s.summary}`), ["Alpha/same/Host", "Beta/same/Host"]);
      const ben = pod.persons.find((p: any) => p.name === "Ben Cohost");
      const benPage = (await b.req("GET", q(ben, a.id))).json;
      assert.deepEqual(benPage.shows.map((s: any) => `${s.title}/${s.match}/${s.summary}`), ["Alpha/same/Host", "Beta/maybe/In 1 episode"]);
      const idx = (await b.req("GET", "/api/v1/people")).json.people;
      assert.deepEqual(idx.find((p: any) => p.name === "Ada Host").shows, 2);
      assert.equal((await b.req("GET", "/api/v1/people/shows?name=")).status, 400);
      assert.equal((await b.req("GET", "/api/v1/people/shows?name=x&from=abc")).status, 400);
      const anon = new Browser(ctx);
      assert.equal((await anon.req("GET", "/api/v1/people")).status, 401);
    });
  });
});
