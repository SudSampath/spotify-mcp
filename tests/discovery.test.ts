import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiscoveryService } from "../src/discovery/service.js";
import { LibraryCache } from "../src/library/cache.js";
import { ListenBrainzClient } from "../src/listenbrainz/client.js";
import { MusicBrainzClient } from "../src/musicbrainz/client.js";
import { PlaylistService } from "../src/playlist/service.js";
import { CatalogService } from "../src/spotify/catalog.js";
import { SpotifyClient } from "../src/spotify/client.js";
import { likedSong } from "./fixtures/library.js";

type Fetch = typeof globalThis.fetch;
const mbid = (index: number) =>
  `${String(index).repeat(8)}-1111-4111-8111-111111111111`;
const artist = (index: number, name: string, tags: Record<string, number>) => ({
  id: String(index).repeat(22),
  name,
  mbid: mbid(index),
  tags,
});
const funk = artist(1, "Funk Artist", { funk: 5, jazz: 4 });
const fusion = artist(2, "Fusion Artist", { funk: 4, jazz: 5 });
const metal = artist(3, "Metal Artist", { metal: 9 });
const untagged = artist(4, "Untagged Artist", {});

let directory: string;
let spotifyFetch: ReturnType<typeof vi.fn<Fetch>>;
let musicbrainzFetch: ReturnType<typeof vi.fn<Fetch>>;
let listenbrainzFetch: ReturnType<typeof vi.fn<Fetch>>;
let globalFetch: ReturnType<typeof vi.fn<Fetch>>;
let discovery: DiscoveryService;
const openCache = () => LibraryCache.open(directory);
const similar = (...rows: [string, string, number][]) =>
  Response.json(
    rows.map(([id, name, score]) => ({ artist_mbid: id, name, score })),
  );
const discover = (input: object) =>
  discovery.discover({
    tags: [],
    seeds: [],
    limit: 10,
    ...input,
  });

/** Saves songs numbered from each artist's index: 11, 12, 21, 22 and so on. */
async function seed(songsEach = 2) {
  const cache = await openCache();
  try {
    const songs = [funk, fusion, metal, untagged].flatMap((value, position) => {
      cache.saveArtist({ id: value.id, name: value.name, genres: [] });
      const key = `musicbrainz:artist:${value.id}`;
      cache.saveTagLookup({
        key,
        artist: value.name,
        tags: Object.entries(value.tags).map(([name, count]) => ({
          name,
          normalized: name,
          count,
          url: `https://musicbrainz.org/tag/${name}`,
        })),
        sourceUrl: `https://musicbrainz.org/artist/${value.mbid}`,
        fetchedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        notFound: false,
      });
      cache.linkArtistTags(value.id, key);
      return Array.from({ length: songsEach }, (_, index) =>
        likedSong((position + 1) * 10 + index + 1, { artists: [value] }),
      );
    });
    cache.saveTracks(
      songs.map(({ track, added_at }) => ({
        uri: track.uri,
        id: track.id,
        title: track.name,
        album: track.album.name,
        year: 2020,
        addedAt: added_at,
        artists: track.artists,
      })),
      "synthetic",
    );
    cache.finishSync(new Date().toISOString(), null, "synthetic");
    cache.savePlaylists([], new Date().toISOString());
  } finally {
    cache.close();
  }
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "spotify-mcp-discovery-"));
  spotifyFetch = vi.fn<Fetch>().mockRejectedValue(new Error("Unexpected"));
  musicbrainzFetch = vi.fn<Fetch>().mockRejectedValue(new Error("Unexpected"));
  listenbrainzFetch = vi.fn<Fetch>(async () => similar());
  // Any client that isn't injected here would use this.
  globalFetch = vi.fn<Fetch>().mockRejectedValue(new Error("Unexpected"));
  vi.stubGlobal("fetch", globalFetch);
  discovery = new DiscoveryService(
    new CatalogService(
      new SpotifyClient({
        fetch: spotifyFetch,
        getAccessToken: async () => "synthetic-token",
      }),
    ),
    {
      musicbrainz: new MusicBrainzClient({
        fetch: musicbrainzFetch,
        minIntervalMs: 0,
        maxRetries: 0,
      }),
      listenbrainz: new ListenBrainzClient({ fetch: listenbrainzFetch }),
      openCache,
    },
  );
});
afterEach(async () => {
  expect(globalFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

const artistsOf = (result: Awaited<ReturnType<typeof discover>>) => [
  ...new Set(result.results.map((track) => track.artists[0])),
];

describe("Track discovery", () => {
  it("Given tags, when enough songs match, then it returns only matching library songs without any request", async () => {
    await seed();
    const result = await discover({ tags: ["funk", "jazz"], limit: 4 });
    expect(result.status).toBe("complete");
    expect(artistsOf(result).sort()).toEqual(["Funk Artist", "Fusion Artist"]);
    expect(result.results[0]?.tags[0]).toMatchObject({
      source: "MusicBrainz",
      level: "artist",
    });
    expect(result).not.toHaveProperty("next_step");
    expect(listenbrainzFetch).not.toHaveBeenCalled();
  });

  it("Given an example by a library artist, then it says which tags it used, ranks similar artists, and leaves out the example", async () => {
    await seed();
    const result = await discover({
      seeds: [{ artist: "Funk Artist", title: "Synthetic Song 11" }],
    });
    expect(result.seeds).toMatchObject([
      { artist_found_in: "library", artist_tags: ["funk", "jazz"] },
    ]);
    expect(artistsOf(result)).toEqual(["Funk Artist", "Fusion Artist"]);
    expect(result.results.map((track) => track.title)).not.toContain(
      "Synthetic Song 11",
    );
    expect(result.results[1]).toMatchObject({
      matched_artist: "Fusion Artist",
      example_artist: false,
      tag_overlap: 0.98,
    });
  });

  it("Given listening similarity, then it surfaces untagged library artists and lists similar artists outside the library", async () => {
    await seed();
    listenbrainzFetch.mockImplementation(async () =>
      similar(
        [mbid(8), "Outside Artist", 200],
        [untagged.mbid, untagged.name, 100],
      ),
    );
    const result = await discover({
      seeds: [{ artist: "Funk Artist", title: "Another Song" }],
    });
    expect(artistsOf(result)).toContain("Untagged Artist");
    expect(artistsOf(result)).not.toContain("Metal Artist");
    expect(result.similar_artists_not_in_library).toEqual(["Outside Artist"]);
  });

  it("Given too few library matches, then it tells the agent to suggest songs and verify them", async () => {
    await seed();
    const result = await discover({ tags: ["metal"], limit: 5 });
    expect(result).toMatchObject({ status: "partial" });
    expect(result.results).toHaveLength(2);
    expect(result.next_step).toMatch(/^3 more tracks.*resolve_tracks/);
  });

  it("Given tags and an example, then every result satisfies both", async () => {
    await seed();
    listenbrainzFetch.mockImplementation(async () =>
      similar([metal.mbid, metal.name, 100]),
    );
    const result = await discover({
      tags: ["jazz"],
      seeds: [{ artist: "Funk Artist", title: "Another Song" }],
    });
    expect(artistsOf(result)).toEqual(["Funk Artist", "Fusion Artist"]);
  });

  it("Given an artist with many songs, then no artist fills the list", async () => {
    await seed(9);
    const result = await discover({
      seeds: [{ artist: "Funk Artist", title: "Another Song" }],
      limit: 8,
    });
    expect(
      result.results.filter((track) => track.artists[0] === "Funk Artist"),
    ).toHaveLength(2);
  });

  it("Given collaborators who rank separately, then their shared lead artist is still capped", async () => {
    await seed(9);
    const cache = await openCache();
    try {
      const songs = Array.from({ length: 9 }, (_, index) =>
        likedSong(100 + index, { artists: [funk, fusion] }),
      );
      cache.saveTracks(
        songs.map(({ track }) => ({
          uri: track.uri,
          id: track.id,
          title: track.name,
          album: track.album.name,
          year: 2020,
          addedAt: "2026-06-01T00:00:00.000Z",
          artists: track.artists,
        })),
        null,
      );
    } finally {
      cache.close();
    }
    const result = await discover({
      seeds: [{ artist: "Funk Artist", title: "Another Song" }],
      limit: 8,
    });
    expect(
      result.results.filter((track) => track.artists[0] === "Funk Artist"),
    ).toHaveLength(2);
    expect(artistsOf(result)).toContain("Fusion Artist");
  });

  it("Given one artist supported by tags and listening, then they outrank a closer tag match without listening", async () => {
    await seed();
    listenbrainzFetch.mockImplementation(async () =>
      similar([mbid(8), "Outside", 100], [fusion.mbid, fusion.name, 10]),
    );
    const cache = await openCache();
    try {
      const twin = { id: "5".repeat(22), name: "Tag Twin", genres: [] };
      cache.saveArtist(twin);
      const { track, added_at } = likedSong(90, { artists: [twin] });
      cache.saveTracks(
        [
          {
            uri: track.uri,
            id: track.id,
            title: track.name,
            album: track.album.name,
            year: 2020,
            addedAt: added_at,
            artists: track.artists,
          },
        ],
        null,
      );
      const source = cache.readTagLookup(`musicbrainz:artist:${funk.id}`);
      if (!source) throw new Error("Missing fixture");
      const key = `musicbrainz:artist:${twin.id}`;
      cache.saveTagLookup({
        ...source,
        key,
        sourceUrl: `https://musicbrainz.org/artist/${mbid(5)}`,
      });
      cache.linkArtistTags(twin.id, key);
    } finally {
      cache.close();
    }
    const result = await discover({
      seeds: [{ artist: "Funk Artist", title: "Another Song" }],
    });
    expect(artistsOf(result)).toEqual([
      "Funk Artist",
      "Fusion Artist",
      "Tag Twin",
    ]);
    expect(result.results.at(-1)).toMatchObject({
      shared_tags: ["funk", "jazz"],
    });
  });

  it("Given a playlist, then its most frequent artists are the examples and its songs are left out", async () => {
    await seed(3);
    const playlistId = "P".repeat(22);
    const entry = (name: string, title: string, index: number) => ({
      item: {
        type: "track",
        uri: `spotify:track:${String(index).padStart(22, "0")}`,
        name: title,
        artists: [{ name }],
      },
    });
    spotifyFetch.mockImplementation(async (url) => {
      const { pathname } = new URL(String(url));
      if (pathname === "/v1/me") return Response.json({ id: "owner" });
      if (pathname.endsWith("/items"))
        return Response.json({
          items: [
            entry("Metal Artist", "Other Metal", 1),
            entry("Funk Artist", "Synthetic Song 11", 2),
            entry("Funk Artist", "Synthetic Song 12", 3),
          ],
          total: 3,
          next: null,
        });
      return Response.json({
        id: playlistId,
        name: "Peloton",
        owner: { id: "owner" },
      });
    });
    const spotify = new SpotifyClient({
      fetch: spotifyFetch,
      getAccessToken: async () => "synthetic-token",
    });
    discovery = new DiscoveryService(new CatalogService(spotify), {
      listenbrainz: new ListenBrainzClient({ fetch: listenbrainzFetch }),
      openCache,
      playlists: new PlaylistService(spotify, openCache),
    });
    const result = await discover({ playlist_id: playlistId });
    expect(result.playlist).toEqual({ name: "Peloton", tracks_left_out: 3 });
    expect(result.seeds.map((value) => value.artist)).toEqual([
      "Funk Artist",
      "Metal Artist",
    ]);
    const titles = result.results.map((track) => track.title);
    expect(titles).toContain("Synthetic Song 13");
    expect(titles).not.toContain("Synthetic Song 11");
    expect(titles).not.toContain("Synthetic Song 12");
  });

  it("Given an example artist outside the library, then it finds their tags through their Spotify link", async () => {
    await seed();
    const id = "9".repeat(22);
    spotifyFetch.mockImplementation(async () =>
      Response.json({
        artists: {
          items: [{ name: "New Artist", uri: `spotify:artist:${id}` }],
        },
      }),
    );
    musicbrainzFetch.mockImplementation(async (url) =>
      Response.json(
        String(url).includes("/url?")
          ? {
              resource: `https://open.spotify.com/artist/${id}`,
              relations: [{ artist: { id: mbid(9) } }],
            }
          : {
              artists: [{ id: mbid(9), tags: [{ name: "metal", count: 3 }] }],
            },
      ),
    );
    const result = await discover({
      seeds: [{ artist: "New Artist", title: "New Song" }],
    });
    expect(result.seeds).toMatchObject([
      { artist_found_in: "musicbrainz", artist_tags: ["metal"] },
    ]);
    expect(artistsOf(result)).toEqual(["Metal Artist"]);
    musicbrainzFetch.mockClear();
    const again = await discover({
      seeds: [{ artist: "New Artist", title: "New Song" }],
    });
    expect(again.results).toEqual(result.results);
    expect(musicbrainzFetch).not.toHaveBeenCalled();
  });

  it("Given ListenBrainz is unavailable, then tag matches still work with one warning", async () => {
    await seed();
    listenbrainzFetch.mockImplementation(
      async () => new Response(null, { status: 503 }),
    );
    const result = await discover({
      seeds: [
        { artist: "Funk Artist", title: "One" },
        { artist: "Fusion Artist", title: "Two" },
      ],
    });
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.warnings).toEqual([
      "ListenBrainz similar artists are unavailable right now.",
    ]);
  });

  it("Given MusicBrainz is busy, then library examples still work and nothing is saved as missing", async () => {
    await seed();
    const id = "9".repeat(22);
    spotifyFetch.mockImplementation(async () =>
      Response.json({
        artists: {
          items: [{ name: "New Artist", uri: `spotify:artist:${id}` }],
        },
      }),
    );
    musicbrainzFetch.mockImplementation(
      async () => new Response(null, { status: 503 }),
    );
    const result = await discover({
      seeds: [
        { artist: "Funk Artist", title: "One" },
        { artist: "New Artist", title: "Two" },
      ],
    });
    expect(artistsOf(result)).toContain("Funk Artist");
    expect(result.warnings).toEqual([
      expect.stringContaining("MusicBrainz is busy"),
      "No style data was found for New Artist.",
    ]);
    const cache = await openCache();
    try {
      expect(cache.readTagLookup(`musicbrainz:artist:${id}`)).toBeNull();
    } finally {
      cache.close();
    }
  });

  it("Given an unknown example artist, then it warns instead of guessing", async () => {
    await seed();
    spotifyFetch.mockImplementation(async () =>
      Response.json({ artists: { items: [] } }),
    );
    const result = await discover({
      seeds: [{ artist: "Nobody", title: "Nothing" }],
    });
    expect(result.results).toEqual([]);
    expect(result.warnings).toEqual(["No style data was found for Nobody."]);
  });

  it("Given an unsynced library, then it asks for a sync", async () => {
    const result = await discover({ tags: ["jazz"] });
    expect(result.warnings).toEqual([
      "Run sync_library to enable library matching.",
    ]);
  });
});
