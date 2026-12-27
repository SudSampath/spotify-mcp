import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LibraryCache } from "../src/library/cache.js";
import { artistLookup } from "../src/musicbrainz/enrichment.js";
import { createServer } from "../src/server.js";
import { SpotifyClient } from "../src/spotify/client.js";
import { likedSong } from "./fixtures/library.js";

type Artist = { id: string; name: string };
type Plan = {
  genres: {
    genre: string;
    songs: number;
    samples: string[];
    preview_id: string;
  }[];
  unsorted: { songs: number; preview_id: string } | null;
  unique_songs: number;
  repeats_merged: number;
  sources: Record<string, unknown>;
  warnings: string[];
};
const artist = (letter: string, name: string): Artist => ({
  id: letter.repeat(22),
  name,
});
const house = artist("H", "House Artist");
const rapper = artist("R", "Rap Artist");
const unknown = artist("U", "Unknown Artist");
const ids = {
  road: "A".repeat(22),
  shazam: "B".repeat(22),
  other: "C".repeat(22),
};
const createdId = "Z".repeat(22);
const uri = (index: number) => likedSong(index).track.uri;
const song = (index: number, by: Artist, name = `Song ${index}`) => {
  const { track, added_at } = likedSong(index);
  return {
    uri: track.uri,
    id: track.id,
    title: name,
    album: "Album",
    year: 2020,
    addedAt: added_at,
    artists: [by],
  };
};

let directory: string;
let client: Client;
let server: McpServer;
let fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
const openCache = () => LibraryCache.open(directory);
async function withCache(action: (cache: LibraryCache) => void) {
  const cache = await openCache();
  try {
    action(cache);
  } finally {
    cache.close();
  }
}
const like = (songs: ReturnType<typeof song>[]) =>
  withCache((cache) => {
    for (const { id, name } of [house, rapper, unknown])
      cache.saveArtist({ id, name, genres: [] });
    cache.saveTracks(songs, null);
    cache.finishSync("2026-01-02T00:00:00.000Z", null, null);
  });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "spotify-mcp-genre-plan-"));
  fetch = vi.fn<typeof globalThis.fetch>(async (input, options) => {
    if (options?.method === "POST")
      return Response.json({ id: createdId, snapshot_id: "new" });
    if (new URL(String(input)).pathname === "/v1/me")
      return Response.json({ id: "me" });
    throw new Error(`Unexpected request: ${input}`);
  });
  await like([song(1, house), song(2, rapper), song(3, unknown)]);
  await withCache((cache) => {
    cache.savePlaylists(
      [
        {
          id: ids.road,
          name: "Road",
          snapshot: "1",
          readable: true,
          // Song 1 is also liked. Song 12 is another release of liked song 2.
          tracks: [
            song(1, house),
            song(11, house),
            song(12, rapper, "Song 2 - 2011 Remaster"),
          ],
        },
        {
          id: ids.shazam,
          name: "Shazam",
          snapshot: "1",
          readable: true,
          tracks: [song(11, house), song(13, house), song(14, unknown)],
        },
        {
          id: ids.other,
          name: "Followed",
          snapshot: "1",
          readable: false,
          tracks: [],
        },
      ],
      "2026-01-02T00:00:00.000Z",
    );
    for (const [value, tag] of [
      [house, "house"],
      [rapper, "rap"],
      [unknown, "british"],
    ] as const)
      cache.saveTagLookup(
        artistLookup(
          value,
          { ids: ["synthetic"], tags: [{ name: tag, count: 1 }] },
          Date.now(),
        ),
      );
    cache.linkKnownArtistTags();
  });
  server = createServer(
    new SpotifyClient({
      fetch,
      getAccessToken: async () => "synthetic-token",
      sleep: async () => {},
    }),
    openCache,
  );
  client = new Client({ name: "synthetic-genre-plan", version: "1.0.0" });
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
const plan = async (args = {}) =>
  (await call("sort_into_genres", args)).data as unknown as Plan;
const sizes = (value: Plan) =>
  Object.fromEntries([
    ...value.genres.map(({ genre, songs }) => [genre, songs]),
    ["unsorted", value.unsorted?.songs ?? 0],
  ]);
const writes = () =>
  fetch.mock.calls.flatMap(([url, options]) =>
    options?.method === "POST"
      ? [
          {
            path: new URL(String(url)).pathname,
            body: JSON.parse(String(options.body)),
          },
        ]
      : [],
  );

it("Given Liked Songs and all playlists, then each song is in one group, counts add up, and unreadable playlists are named", async () => {
  const value = await plan();
  expect(sizes(value)).toEqual({
    "Dance & Electronic": 3,
    "Hip-Hop": 1,
    unsorted: 2,
  });
  expect(value).toMatchObject({
    unique_songs: 6,
    repeats_merged: 1,
    sources: { playlists: ["Road", "Shazam"], not_readable: ["Followed"] },
    warnings: [],
  });
  expect(value.genres[1]?.samples).toEqual(["Rap Artist – Song 2"]);
  expect(writes()).toEqual([]);
});

it("Given chosen sources, then only their songs are sorted", async () => {
  expect(sizes(await plan({ playlists: "none" }))).toEqual({
    "Dance & Electronic": 1,
    "Hip-Hop": 1,
    unsorted: 1,
  });
  expect(sizes(await plan({ liked: false, playlists: [ids.road] }))).toEqual({
    "Dance & Electronic": 2,
    "Hip-Hop": 1,
    unsorted: 0,
  });
  expect(sizes(await plan({ playlists: [ids.shazam] }))).toEqual({
    "Dance & Electronic": 3,
    "Hip-Hop": 1,
    unsorted: 2,
  });
  const followed = await call("sort_into_genres", { playlists: [ids.other] });
  expect(followed.text).toContain("only follows can't be read");
  expect(
    (await call("sort_into_genres", { liked: false, playlists: "none" }))
      .isError,
  ).toBe(true);
});

it("Given one approved genre, then its previewed songs become one private playlist and nothing else is created", async () => {
  const { genres } = await plan();
  const preview_id = genres[0]?.preview_id;
  const first = await call("get_preview_tracks", { preview_id, limit: 2 });
  expect(first.data).toMatchObject({ total: 3, returned: 2, next_offset: 2 });
  const last = await call("get_preview_tracks", { preview_id, offset: 2 });
  expect(last.data.next_offset).toBeNull();
  expect(
    [first, last].flatMap(({ text }) => text.split("\n").slice(1)),
  ).toEqual([
    "House Artist – Song 13 – playlist",
    "House Artist – Song 11 – playlist",
    "House Artist – Song 1 – library",
  ]);
  await call("commit_playlist", { preview_id });
  await call("commit_playlist", { preview_id });
  expect(writes()).toEqual([
    {
      path: "/v1/me/playlists",
      body: { name: "Dance & Electronic", description: "", public: false },
    },
    {
      path: `/v1/playlists/${createdId}/items`,
      body: { uris: [13, 11, 1].map(uri) },
    },
  ]);
});

it("Given a genre with 1,250 songs, then all go into one playlist once each and the reply stays short", async () => {
  const many = Array.from({ length: 1_250 }, (_, index) =>
    song(index + 100, rapper),
  );
  await like(many);
  const { genres } = await plan({ playlists: "none" });
  expect(genres[0]).toMatchObject({ genre: "Hip-Hop", songs: 1_251 });
  const { data, text } = await call("commit_playlist", {
    preview_id: genres[0]?.preview_id,
  });
  expect(data).toMatchObject({
    status: "committed",
    added_count: 1_251,
    added_uri_count: 1_251,
  });
  expect(text.length).toBeLessThan(1_000);
  const [created, ...batches] = writes();
  expect(created?.path).toBe("/v1/me/playlists");
  expect(new Set(batches.map(({ path }) => path)).size).toBe(1);
  expect(batches.flatMap(({ body }) => body.uris).sort()).toEqual(
    [uri(2), ...many.map((value) => value.uri)].sort(),
  );
});

it("Given titles made only of symbols, then different songs are not merged", async () => {
  await like([song(50, house, "???"), song(51, house, "!!!")]);
  expect(await plan({ playlists: "none" })).toMatchObject({
    unique_songs: 5,
    repeats_merged: 0,
  });
});

it("Given nothing is synced, then it asks for a sync", async () => {
  await rm(directory, { recursive: true, force: true });
  const { isError, text } = await call("sort_into_genres");
  expect(isError).toBe(true);
  expect(text).toContain("Run sync_library");
});
