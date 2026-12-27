import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LibraryCache } from "../src/library/cache.js";
import { MusicBrainzClient } from "../src/musicbrainz/client.js";
import { artistLookup } from "../src/musicbrainz/enrichment.js";
import { PlaylistService } from "../src/playlist/service.js";
import { PlaylistSorter } from "../src/playlist/sort.js";
import { createServer } from "../src/server.js";
import { SpotifyClient } from "../src/spotify/client.js";
import { likedSong } from "./fixtures/library.js";

type Fetch = typeof globalThis.fetch;
const artist = (letter: string, name: string) => ({
  id: letter.repeat(22),
  name,
});
const house = artist("H", "House Artist");
const rapper = artist("R", "Rap Artist");
const unknown = artist("U", "Unknown Artist");
const newcomer = artist("N", "New Artist");
const playlistId = "P".repeat(22);
const createdId = "Z".repeat(22);

let directory: string;
let client: Client;
let server: McpServer;
let fetch: ReturnType<typeof vi.fn<Fetch>>;
let musicbrainz: ReturnType<typeof vi.fn<Fetch>>;
let songs: ReturnType<typeof likedSong>[];
let extras: unknown[];
const openCache = () => LibraryCache.open(directory);
const uri = (index: number) => likedSong(index).track.uri;
const by = (index: number, ...artists: { id: string; name: string }[]) =>
  likedSong(index, { artists });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "spotify-mcp-sort-"));
  extras = [];
  songs = [
    by(1, unknown),
    by(2, rapper),
    by(3, house, rapper),
    by(4, unknown, rapper),
    by(5, house),
    by(6, house),
    by(5, house),
  ];
  const catalog = [by(20, newcomer), by(21, rapper), by(22, unknown)];
  fetch = vi.fn<Fetch>(async (input, options) => {
    const { pathname, searchParams } = new URL(String(input));
    if (options?.method === "POST")
      return Response.json({ id: createdId, snapshot_id: "new" });
    if (pathname === "/v1/me") return Response.json({ id: "me" });
    if (pathname.endsWith("/items")) {
      const offset = Number(searchParams.get("offset"));
      const all = [
        ...songs.map((song) => ({
          added_at: song.added_at,
          item: { type: "track", ...song.track },
        })),
        ...extras,
      ];
      return Response.json({
        items: all.slice(offset, offset + 100),
        total: all.length,
        next: all.length > offset + 100 ? "more" : null,
      });
    }
    if (pathname === `/v1/playlists/${playlistId}`)
      return Response.json({
        id: playlistId,
        name: "Peloton",
        owner: { id: "me" },
      });
    const song = [...catalog, ...songs].find(({ track }) =>
      pathname.endsWith(track.id),
    );
    if (song) return Response.json(song.track);
    throw new Error(`Unexpected request: ${pathname}`);
  });
  musicbrainz = vi.fn<Fetch>(async (input) => {
    const url = new URL(String(input));
    return url.pathname.endsWith("/url")
      ? Response.json({
          resource: `https://open.spotify.com/artist/${newcomer.id}`,
          relations: [
            { artist: { id: "11111111-1111-4111-8111-111111111111" } },
          ],
        })
      : Response.json({
          artists: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              tags: [{ name: "techno", count: 2 }],
            },
          ],
        });
  });
  const cache = await openCache();
  try {
    // Expired lookups are still used and are not repeated.
    for (const [value, tag] of [
      [house, "house"],
      [rapper, "rap"],
      [unknown, "british"],
    ] as const)
      cache.saveTagLookup(
        artistLookup(
          value,
          { ids: ["synthetic"], tags: [{ name: tag, count: 1 }] },
          0,
        ),
      );
  } finally {
    cache.close();
  }
  const spotify = new SpotifyClient({
    fetch,
    getAccessToken: async () => "synthetic-token",
    sleep: async () => {},
  });
  const playlists = new PlaylistService(spotify, openCache);
  server = createServer(
    spotify,
    openCache,
    playlists,
    undefined,
    new PlaylistSorter(
      playlists,
      new MusicBrainzClient({
        fetch: musicbrainz,
        sleep: async () => {},
        maxRetries: 0,
      }),
    ),
  );
  client = new Client({ name: "synthetic-sort", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
});
afterEach(async () => {
  await client.close();
  await server.close();
  await rm(directory, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const response = await client.callTool({ name, arguments: args });
  return {
    isError: response.isError === true,
    text: (response.content as { text: string }[])[0]?.text ?? "",
    data: response.structuredContent as Record<string, unknown>,
  };
}
const sort = (args = {}) =>
  call("sort_playlist", { playlist_id: playlistId, ...args });
const writes = () =>
  fetch.mock.calls.flatMap(([url, options]) =>
    options?.method && options.method !== "GET"
      ? [
          {
            path: new URL(String(url)).pathname,
            body: JSON.parse(String(options.body)),
          },
        ]
      : [],
  );

it("Given a playlist and new songs, then the preview groups every song once by genre and marks the new ones", async () => {
  extras = [{ is_local: true, item: null }];
  const { data, text } = await sort({ uris: [uri(20), uri(21), uri(22)] });
  expect(data).toMatchObject({
    action: "create",
    name: "Peloton (sorted)",
    public: false,
    track_count: 9,
    new_songs: 3,
    source_playlist: { songs: 6, repeats_removed: 1, not_copyable: 1 },
    genres: [
      { genre: "Dance & Electronic", songs: 4 },
      { genre: "Hip-Hop", songs: 3 },
      { genre: null, songs: 2 },
    ],
    warnings: [expect.stringContaining("library has not been synced")],
  });
  expect(text.slice(text.indexOf("\n")).trim().split("\n")).toEqual([
    "Dance & Electronic (4)",
    "House Artist, Rap Artist – Synthetic Song 3",
    "House Artist – Synthetic Song 5",
    "House Artist – Synthetic Song 6",
    "NEW (catalog) New Artist – Synthetic Song 20",
    "",
    "Hip-Hop (3)",
    "Rap Artist – Synthetic Song 2",
    "Unknown Artist, Rap Artist – Synthetic Song 4",
    "NEW (catalog) Rap Artist – Synthetic Song 21",
    "",
    "No genre found (2)",
    "Unknown Artist – Synthetic Song 1",
    "NEW (catalog) Unknown Artist – Synthetic Song 22",
  ]);
  expect(writes()).toEqual([]);
  // Only the artist never seen before is looked up.
  expect(musicbrainz).toHaveBeenCalledTimes(2);
});

it("Given approval, then one new private playlist gets the sorted songs and the original is untouched", async () => {
  const { data } = await sort({ name: "Ride", uris: [uri(20)] });
  const commit = await call("commit_playlist", { preview_id: data.preview_id });
  expect(commit.data.status).toBe("committed");
  expect(writes()).toEqual([
    {
      path: "/v1/me/playlists",
      body: { name: "Ride", description: "", public: false },
    },
    {
      path: `/v1/playlists/${createdId}/items`,
      body: { uris: [3, 5, 6, 20, 2, 4, 1].map(uri) },
    },
  ]);
});

it("Given new songs already in the playlist, then they are listed and not added again", async () => {
  const { data } = await sort({ uris: [uri(3), uri(21)] });
  expect(data).toMatchObject({
    new_songs: 1,
    track_count: 7,
    already_present: [{ uri: uri(3), reason: "same_track" }],
  });
});

it("Given MusicBrainz is busy, then the new song is kept without a genre and the user is told", async () => {
  musicbrainz.mockResolvedValue(new Response(null, { status: 503 }));
  const { data, text } = await sort({ uris: [uri(20)] });
  expect(data).toMatchObject({
    track_count: 7,
    warnings: expect.arrayContaining([
      expect.stringContaining("MusicBrainz is busy"),
    ]),
  });
  expect(text.slice(text.indexOf("No genre found"))).toContain(
    "NEW (catalog) New Artist",
  );
});

it("Given 620 songs, then all are committed once each; given over 1,000, then nothing is prepared", async () => {
  const many = (length: number) =>
    Array.from({ length }, (_, index) =>
      by(index + 100, index % 2 ? house : rapper),
    );
  songs = many(620);
  const { data } = await sort();
  await call("commit_playlist", { preview_id: data.preview_id });
  const added = writes().flatMap(({ body }) => (body.uris as string[]) ?? []);
  expect([...added].sort()).toEqual(songs.map(({ track }) => track.uri).sort());
  songs = many(1_001);
  const tooMany = await sort();
  expect(tooMany.isError).toBe(true);
  expect(tooMany.text).toContain("up to 1000");
});
