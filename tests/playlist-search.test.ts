import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryCache } from "../src/library/cache.js";
import { createServer } from "../src/server.js";
import { SpotifyClient } from "../src/spotify/client.js";
import {
  jazzArtist,
  libraryPage,
  likedSong,
  rockArtist,
} from "./fixtures/library.js";

interface FakePlaylist {
  id: string;
  name: string;
  songs: number[];
  snapshot: string;
  owner?: string;
  status?: number;
}
const id = (letter: string) => letter.repeat(22);
const uri = (index: number) => likedSong(index).track.uri;
/** Odd songs are by the jazz artist, even songs by the rock artist. */
const song = (index: number) =>
  likedSong(index, { artists: [index % 2 ? jazzArtist : rockArtist] });

let directory: string;
let client: Client;
let server: McpServer;
let fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
let liked: number[];
let playlists: FakePlaylist[];
const openCache = () => LibraryCache.open(directory);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "spotify-mcp-playlist-search-"));
  liked = [1, 2];
  playlists = [
    { id: id("R"), name: "Road Trip", songs: [2, 3], snapshot: "r1" },
    { id: id("S"), name: "Shazam", songs: [3, 4], snapshot: "s1" },
    {
      id: id("F"),
      name: "Followed",
      songs: [9],
      snapshot: "f1",
      owner: "other",
    },
  ];
  fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/v1/me") return Response.json({ id: "me" });
    if (pathname === "/v1/me/tracks")
      return libraryPage([...liked].sort((a, b) => b - a).map(song));
    if (pathname === "/v1/me/playlists")
      return Response.json({
        items: playlists.map((playlist) => ({
          id: playlist.id,
          name: playlist.name,
          owner: { id: playlist.owner ?? "me" },
          snapshot_id: playlist.snapshot,
        })),
        total: playlists.length,
        next: null,
      });
    const playlist = playlists.find((value) => pathname.includes(value.id));
    if (playlist?.status) return Response.json({}, { status: playlist.status });
    if (playlist)
      return Response.json({
        items: playlist.songs.map((index) => ({
          added_at: song(index).added_at,
          item: { type: "track", ...song(index).track },
        })),
        total: playlist.songs.length,
        next: null,
      });
    const artist = [jazzArtist, rockArtist].find((value) =>
      pathname.endsWith(value.id),
    );
    if (artist) return Response.json(artist);
    throw new Error(`Unexpected request: ${pathname}`);
  });
  server = createServer(
    new SpotifyClient({
      fetch,
      getAccessToken: async () => "synthetic-token",
      sleep: async () => {},
    }),
    openCache,
  );
  client = new Client({ name: "synthetic-playlist-search", version: "1.0.0" });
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
const search = async (args = {}) => {
  const { text } = await call("get_library", args);
  return text.split("\n").slice(1).filter(Boolean);
};
const uris = (lines: string[]) =>
  lines.map((line) => line.split(" – ").at(-1)).sort();
const reads = () =>
  fetch.mock.calls.filter(([url]) => String(url).includes("/items")).length;

describe("Searching all playlists", () => {
  it("Given songs in playlists and Liked Songs, when synced, then each is found once with its playlists named", async () => {
    const { data } = await call("sync_library");
    expect(data).toMatchObject({
      total_tracks: 2,
      playlists: {
        status: "complete",
        searchable: 2,
        not_readable: 1,
        not_readable_names: ["Followed"],
        songs: 3,
        songs_not_in_liked: 2,
      },
    });
    const lines = await search();
    expect(uris(lines)).toEqual([1, 2, 3, 4].map(uri));
    const line = (index: number) =>
      lines.find((value) => value.endsWith(uri(index)));
    expect(line(1)).not.toContain(" in ");
    expect(line(2)).toContain(" – in Road Trip – ");
    expect(line(3)).toContain(" – in Road Trip, Shazam (not liked) – ");
  });

  it("Given a source or chosen playlists, then only those are searched, along with other filters", async () => {
    await call("sync_library");
    expect(uris(await search({ source: "liked" }))).toEqual([1, 2].map(uri));
    expect(uris(await search({ source: "playlists" }))).toEqual(
      [2, 3, 4].map(uri),
    );
    expect(
      uris(await search({ in_playlists: [id("S")], artist: jazzArtist.name })),
    ).toEqual([uri(3)]);
    const followed = await call("get_library", { in_playlists: [id("F")] });
    expect(followed).toMatchObject({ isError: true });
    expect(followed.text).toContain("only follows can't be read");
  });

  it("Given one changed playlist, when synced again, then only it is read and removed songs disappear", async () => {
    await call("sync_library");
    expect(reads()).toBe(2);
    Object.assign(playlists[1] ?? {}, { songs: [4], snapshot: "s2" });
    await call("sync_library");
    expect(reads()).toBe(3);
    expect(uris(await search({ in_playlists: [id("S")] }))).toEqual([uri(4)]);
    // Song 3 is still in the other playlist until that playlist is deleted.
    expect(uris(await search())).toEqual([1, 2, 3, 4].map(uri));
    playlists = playlists.slice(1);
    await call("sync_library");
    expect(uris(await search())).toEqual([1, 2, 4].map(uri));
  });

  it("Given an unliked song that is in a playlist, when fully synced, then it stays searchable as not liked", async () => {
    await call("sync_library");
    liked = [1];
    const { data } = await call("sync_library", { full: true });
    expect(data).toMatchObject({ tracks_removed: 1, total_tracks: 1 });
    expect(uris(await search({ source: "liked" }))).toEqual([uri(1)]);
    expect(await search({ artist: rockArtist.name })).toContainEqual(
      expect.stringContaining("in Road Trip (not liked)"),
    );
    liked = [1, 2];
    await call("sync_library", { full: true });
    expect(uris(await search({ source: "liked" }))).toEqual([1, 2].map(uri));
  });

  it("Given a playlist fails to load, then Liked Songs still sync and saved playlists are kept", async () => {
    await call("sync_library");
    liked = [1, 2, 5];
    Object.assign(playlists[0] ?? {}, { songs: [], snapshot: "r2" });
    Object.assign(playlists[1] ?? {}, { status: 500, snapshot: "s2" });
    const { data, isError } = await call("sync_library");
    expect(isError).toBe(false);
    expect(data).toMatchObject({
      tracks_added: 1,
      playlists: { status: "failed" },
    });
    expect(uris(await search())).toEqual([1, 2, 3, 4, 5].map(uri));
  });

  it("Given a playlist Spotify refuses to share, then it is reported and the rest are saved", async () => {
    Object.assign(playlists[1] ?? {}, { status: 403 });
    expect((await call("sync_library")).data.playlists).toMatchObject({
      status: "complete",
      searchable: 1,
      not_readable_names: ["Shazam", "Followed"],
    });
  });

  it("Given an artist with no title as the example, then discovery finds and labels songs from playlists", async () => {
    const cache = await openCache();
    try {
      // Looked up before the artist joined the library, so not linked yet.
      cache.saveTagLookup({
        key: `musicbrainz:artist:${jazzArtist.id}`,
        artist: jazzArtist.name,
        tags: [{ name: "funk", normalized: "funk", count: 3, url: "" }],
        sourceUrl: "https://musicbrainz.org",
        fetchedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        notFound: false,
      });
    } finally {
      cache.close();
    }
    await call("sync_library");
    const { data } = await call("discover_tracks", {
      seeds: [{ artist: jazzArtist.name }],
    });
    expect(data.results).toMatchObject([
      { uri: uri(3), source: "playlist", playlists: ["Road Trip", "Shazam"] },
      { uri: uri(1), source: "library", playlists: [] },
    ]);
    const preview = await call("create_playlist", {
      name: "Synthetic",
      uris: [uri(1), uri(3)],
    });
    expect(preview.data.tracks).toMatchObject([
      { source: "library" },
      { source: "playlist" },
    ]);
  });

  it("Given an example artist with no style data, then their own saved songs are still found", async () => {
    await call("sync_library");
    const serve = fetch.getMockImplementation();
    fetch.mockImplementation(async (input, options) =>
      String(input).includes("/search?")
        ? Response.json({ artists: { items: [], total: 0 } })
        : (serve?.(input, options) ?? Response.error()),
    );
    const { data } = await call("discover_tracks", {
      seeds: [{ artist: rockArtist.name }],
    });
    expect(data.results).toMatchObject([
      { uri: uri(4), example_artist: true },
      { uri: uri(2), example_artist: true },
    ]);
  });

  it("Given a library saved before playlists were supported, then its songs count as liked and a sync is suggested", async () => {
    playlists = [];
    await call("sync_library");
    // An account with no playlists is still fully synced.
    expect((await call("get_library")).text).not.toContain("not saved yet");
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(join(directory, "library.sqlite"));
    old.exec(
      "DROP TABLE playlist_tracks; DROP TABLE playlists; DROP TABLE playlist_sync; ALTER TABLE tracks DROP COLUMN liked",
    );
    old.close();
    const { text } = await call("get_library", { source: "liked" });
    expect(text).toContain("total=2");
    expect(text).toContain("Playlists are not saved yet");
  });
});
