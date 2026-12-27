import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryCache } from "../src/library/cache.js";
import { MusicBrainzClient } from "../src/musicbrainz/client.js";
import { tagLibraryArtists } from "../src/musicbrainz/enrichment.js";
import { libraryLine } from "../src/tools/library.js";
import { jazzArtist, likedSong, rockArtist } from "./fixtures/library.js";

const JAZZ_MBID = "11111111-1111-4111-8111-111111111111";
const OTHER_MBID = "22222222-2222-4222-8222-222222222222";
const DAY = 24 * 60 * 60 * 1_000;
const link = (id: string, ...mbids: string[]) => ({
  resource: `https://open.spotify.com/artist/${id}`,
  relations: mbids.map((mbid) => ({ artist: { id: mbid } })),
});
const busy = () => new Response("busy", { status: 503 });

let directory: string;
let now: number;
let fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
let sleeps: number[];
let client: MusicBrainzClient;
const openCache = () => LibraryCache.open(directory);
const tag = () => tagLibraryArtists({ client, openCache, now: () => now });

/** Serves one linked, tagged artist and leaves every other artist unlinked. */
function serve(url: string): Response {
  const { pathname, searchParams } = new URL(url);
  // Like the real API: a list for several resources, 404 for one unknown.
  if (pathname.endsWith("/url"))
    return searchParams.getAll("resource").length === 1
      ? new Response(null, { status: 404 })
      : Response.json({ urls: [link(jazzArtist.id, JAZZ_MBID)] });
  return Response.json({
    artists: [
      {
        id: JAZZ_MBID,
        tags: [
          { name: "Funk", count: 2 },
          { name: "jazz", count: 9 },
          { name: "wrong", count: 0 },
          { name: "disputed", count: -1 },
        ],
      },
    ],
  });
}

async function seed(artists = [jazzArtist, rockArtist]) {
  const cache = await openCache();
  try {
    const songs = artists.map((artist, index) => {
      cache.saveArtist(artist);
      return likedSong(index + 1, { artists: [artist] });
    });
    cache.saveTracks(
      songs.map((song) => ({
        uri: song.track.uri,
        id: song.track.id,
        title: song.track.name,
        album: song.track.album.name,
        year: 2020,
        addedAt: song.added_at,
        artists: song.track.artists,
      })),
      "synthetic",
    );
    cache.finishSync(new Date(now).toISOString(), null, "synthetic");
  } finally {
    cache.close();
  }
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "spotify-mcp-musicbrainz-"));
  now = Date.UTC(2026, 0, 1);
  sleeps = [];
  fetch = vi.fn<typeof globalThis.fetch>(async (url) => serve(String(url)));
  client = new MusicBrainzClient({
    fetch,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("MusicBrainz artist tagging", () => {
  it("Given a synced library, when the job completes, then every artist has a recorded result and coverage is reported", async () => {
    await seed();
    expect(await tag()).toMatchObject({
      status: "complete",
      artists: 2,
      looked_up: { tagged: 1, untagged: 0, not_found: 1 },
      coverage: {
        tracks_with_artist_tags: 1,
        artists: {
          total: 2,
          recorded: 2,
          tagged: 1,
          not_found: 1,
          unprocessed: 0,
        },
      },
    });
  });

  it("Given a tag filter, then matches name MusicBrainz and the artist level, and ignore tags without positive votes", async () => {
    await seed();
    await tag();
    const cache = await openCache();
    try {
      const filter = { limit: 10, offset: 0 };
      const { tracks } = cache.query({ ...filter, tag: "funk" }, now);
      expect(tracks).toHaveLength(1);
      expect(tracks[0]?.tags.map((value) => value.name)).toEqual([
        "jazz",
        "Funk",
      ]);
      expect(tracks[0]?.tags[0]).toMatchObject({
        source: "MusicBrainz",
        level: "artist",
        source_url: `https://musicbrainz.org/artist/${JAZZ_MBID}`,
      });
      if (tracks[0])
        expect(libraryLine(tracks[0], undefined, "funk")).toContain(
          "MusicBrainz artist: Funk",
        );
      for (const missing of ["wrong", "disputed"])
        expect(cache.query({ ...filter, tag: missing }, now).total).toBe(0);
      const later = cache.query({ ...filter, tag: "funk" }, now + 91 * DAY);
      expect(later.tracks[0]?.tags[0]?.stale).toBe(true);
    } finally {
      cache.close();
    }
  });

  it("Given a completed run, then a rerun makes no requests until results expire", async () => {
    await seed();
    await tag();
    fetch.mockClear();
    expect(await tag()).toMatchObject({ already_fresh: 2 });
    expect(fetch).not.toHaveBeenCalled();
    now += 31 * DAY;
    expect(await tag()).toMatchObject({ already_fresh: 1 });
  });

  it("Given a job interrupted after its first batch, when rerun, then finished artists aren't looked up again", async () => {
    const many = Array.from({ length: 150 }, (_, index) => ({
      id: String(index).padStart(22, "0"),
      name: `Artist ${String(index).padStart(3, "0")}`,
      genres: [],
    }));
    await seed(many);
    fetch.mockImplementation(async () => Response.json({ urls: [] }));
    const abort = new AbortController();
    await expect(
      tagLibraryArtists({
        client,
        openCache,
        now: () => now,
        signal: abort.signal,
        onProgress: () => abort.abort(),
      }),
    ).rejects.toThrow();
    fetch.mockClear();
    expect(await tag()).toMatchObject({
      already_fresh: 100,
      looked_up: { not_found: 50 },
    });
    const url = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(url.searchParams.getAll("resource")).toHaveLength(50);
  });

  it("Given an unsynced library, then it asks for a sync without any request", async () => {
    expect(await tag()).toMatchObject({ status: "needs_sync" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Retired Last.fm data", () => {
  it("Given a library with old Last.fm tags, when opened, then they are dropped and MusicBrainz tags stay", async () => {
    await seed();
    await tag();
    const path = join(directory, "library.sqlite");
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(path);
    old.exec(`
      INSERT INTO lastfm_lookups (cache_key, level, artist, tags, source_url, fetched_at, expires_at, not_found)
        VALUES ('lastfm:artist:x', 'artist', 'Old', '[{"name":"old","normalized":"old"}]', 'https://www.last.fm', 1, 2, 0);
      UPDATE lastfm_artist_links SET lookup_key = 'lastfm:artist:x' WHERE artist_id = '${rockArtist.id}';
      CREATE TABLE lastfm_track_links (track_uri TEXT PRIMARY KEY, lookup_key TEXT REFERENCES lastfm_lookups(cache_key));
      INSERT INTO lastfm_track_links VALUES ('spotify:track:x', 'lastfm:artist:x');
    `);
    old.close();
    const cache = await openCache();
    try {
      const filter = { limit: 10, offset: 0 };
      expect(cache.query({ ...filter, tag: "old" }, now).total).toBe(0);
      expect(cache.query({ ...filter, tag: "funk" }, now).total).toBe(1);
      expect(cache.count()).toBe(2);
    } finally {
      cache.close();
    }
  });
});

describe("Tagging command", () => {
  const cli = fileURLToPath(
    new URL("../dist/musicbrainz/enrich-all-cli.js", import.meta.url),
  );
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [cli, ...args]);

  it("Given --status, then it prints saved coverage", async () => {
    await seed();
    await tag();
    const { stdout } = await run("--status", "--data-dir", directory);
    expect(JSON.parse(stdout)).toMatchObject({
      event: "coverage",
      coverage: { total_tracks: 2, artist_tag_coverage_percent: 50 },
    });
  });

  it("Given an unknown option, then it fails without echoing it", async () => {
    await expect(run("--private-value")).rejects.toMatchObject({
      code: 1,
      stderr: expect.not.stringContaining("private-value"),
    });
  });
});

describe("MusicBrainz client", () => {
  const two = [jazzArtist.id, rockArtist.id];

  it("Given busy responses, then it backs off, retries, and never exceeds one request per second", async () => {
    const starts: number[] = [];
    let failures = 2;
    fetch.mockImplementation(async (url) => {
      starts.push(now);
      return failures-- > 0 ? busy() : serve(String(url));
    });
    expect((await client.getArtists(two)).size).toBe(1);
    expect(sleeps.slice(0, 2)).toEqual([2_000, 4_000]);
    for (let index = 1; index < starts.length; index++)
      expect(
        (starts[index] ?? 0) - (starts[index - 1] ?? 0),
      ).toBeGreaterThanOrEqual(1_000);
  });

  it("Given a longer Retry-After, then it waits that long", async () => {
    fetch.mockImplementationOnce(
      async () =>
        new Response(null, { status: 503, headers: { "Retry-After": "20" } }),
    );
    await client.getArtists(two);
    expect(sleeps[0]).toBe(20_000);
  });

  it("Given a server that stays busy, then it stops with a resumable error", async () => {
    fetch.mockImplementation(async () => busy());
    await expect(client.getArtists(two)).rejects.toThrow(/Rerun later/);
    expect(fetch).toHaveBeenCalledTimes(9);
  });

  it("Given a rejected request, then it fails without retrying", async () => {
    fetch.mockImplementation(async () => new Response(null, { status: 400 }));
    await expect(client.getArtists(two)).rejects.toThrow(/HTTP 400/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("Given one artist, then it handles both a bare link and a 404", async () => {
    fetch.mockImplementationOnce(async () =>
      Response.json(link(jazzArtist.id, JAZZ_MBID)),
    );
    expect((await client.getArtists([jazzArtist.id])).size).toBe(1);
    fetch.mockImplementationOnce(
      async () => new Response(null, { status: 404 }),
    );
    expect((await client.getArtists([jazzArtist.id])).size).toBe(0);
  });

  it("Given an artist missing from the search index, then it reads that artist directly", async () => {
    fetch.mockImplementation(async (url) => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith("/url"))
        return Response.json({ urls: [link(jazzArtist.id, OTHER_MBID)] });
      if (pathname.endsWith(OTHER_MBID))
        return Response.json({
          id: OTHER_MBID,
          tags: [{ name: "soul", count: 1 }],
        });
      return Response.json({ artists: [] });
    });
    const found = await client.getArtists(two);
    expect(found.get(jazzArtist.id)?.tags).toEqual([
      { name: "soul", count: 1 },
    ]);
  });

  it("Given a contact, then the User-Agent uses it instead of the repository URL", async () => {
    const agent = () =>
      new Headers(fetch.mock.lastCall?.[1]?.headers).get("User-Agent");
    await client.getArtists(two);
    expect(agent()).toBe(
      "spotify-mcp/0.1.0 ( https://github.com/SudSampath/spotify-mcp )",
    );
    await new MusicBrainzClient({
      fetch,
      minIntervalMs: 0,
      contact: "https://example.com/contact\n",
    }).getArtists(two);
    expect(agent()).toBe("spotify-mcp/0.1.0 ( https://example.com/contact )");
  });
});
