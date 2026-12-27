import type { LibraryCache } from "../library/cache.js";
import { broadGenre } from "../library/genres.js";
import { MusicBrainzClient } from "../musicbrainz/client.js";
import { cacheKey, lookUpArtists } from "../musicbrainz/enrichment.js";
import { normalizeName, trackIdentity } from "../spotify/catalog.js";
import type { PlaylistService } from "./service.js";
import type { PreviewTrack } from "./store.js";

/** More than this is too long to show in full for approval. */
export const MAX_SORTED_TRACKS = 1_000;
const NAME_LIMIT = 100;
const SAMPLES = 8;
const SUFFIX = " (sorted)";

/** A song to sort, with what is needed to find its genre. */
export interface SortableTrack extends PreviewTrack {
  artist_ids: (string | null)[];
  is_new: boolean;
}

type SavedSong = ReturnType<LibraryCache["identityTracks"]>[number];

export interface GenreGroup<T = SortableTrack> {
  /** Null when no credited artist has a known genre. */
  genre: string | null;
  tracks: T[];
}

/** Reads each artist's broad genre from saved tags, even expired ones. */
function genreReader(cache: LibraryCache) {
  const genres = new Map<string, string | null>();
  return (id: string): string | null => {
    let genre = genres.get(id);
    if (genre === undefined) {
      genre = broadGenre(cache.readTagLookup(cacheKey(id), 0)?.tags ?? []);
      genres.set(id, genre);
    }
    return genre;
  };
}

/** Largest genre first, songs without one last, otherwise in the given order. */
export function groupByGenre<T extends { artist_ids: (string | null)[] }>(
  tracks: T[],
  genreOf: (artistId: string) => string | null,
): GenreGroup<T>[] {
  const groups = new Map<string | null, T[]>();
  for (const track of tracks) {
    let genre: string | null = null;
    // The lead artist decides; guests only count when the lead has no genre.
    for (const id of track.artist_ids) {
      genre = id ? genreOf(id) : null;
      if (genre) break;
    }
    const group = groups.get(genre) ?? [];
    group.push(track);
    groups.set(genre, group);
  }
  return [...groups]
    .map(([genre, songs]) => ({ genre, tracks: songs }))
    .sort(
      (a, b) =>
        Number(a.genre === null) - Number(b.genre === null) ||
        b.tracks.length - a.tracks.length,
    );
}

/** One song each by a genre's most frequent artists, to show what it holds. */
function samples(tracks: { name: string; artists: string[] }[]): string[] {
  const artists = new Map<string, { count: number; title: string }>();
  for (const { artists: names, name } of tracks) {
    const lead = names[0] ?? "";
    const entry = artists.get(lead) ?? { count: 0, title: name };
    entry.count++;
    artists.set(lead, entry);
  }
  return [...artists]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, SAMPLES)
    .map(([artist, { title }]) => `${artist} – ${title}`);
}

export class PlaylistSorter {
  constructor(
    private readonly playlists: PlaylistService,
    // A chat tool needs an answer soon, so retry often instead of backing off.
    private readonly musicbrainz = new MusicBrainzClient({
      maxBackoffMs: 1_500,
    }),
    private readonly now: () => number = Date.now,
  ) {}

  /** Previews a new playlist: the songs of an existing one by genre, plus new songs. */
  async sort(
    input: { playlist_id: string; name?: string | undefined; uris: string[] },
    signal?: AbortSignal,
  ) {
    const source = await this.playlists.allTracks(input.playlist_id, signal);
    let groups: GenreGroup[] = [];
    const warnings: string[] = [];
    const arrange = async (tracks: SortableTrack[], cache: LibraryCache) => {
      if (tracks.length > MAX_SORTED_TRACKS)
        throw new Error(
          `This would be ${tracks.length} songs, and sort_playlist handles up to ${MAX_SORTED_TRACKS}. Nothing was prepared.`,
        );
      const artists = new Map<string, string>();
      for (const track of tracks)
        track.artist_ids.forEach((id, index) => {
          if (id) artists.set(id, track.artists[index] ?? "");
        });
      const complete = await lookUpArtists(
        cache,
        this.musicbrainz,
        [...artists]
          .map(([id, name]) => ({ id, name }))
          // Expired tags still name a genre, so only look up new artists.
          .filter(({ id }) => !cache.readTagLookup(cacheKey(id), 0)),
        { now: this.now, signal },
      );
      if (!complete)
        warnings.push(
          "MusicBrainz is busy, so some artists have no genre yet. Their songs are in the last group; sorting again later may place them.",
        );
      groups = groupByGenre(tracks, genreReader(cache));
      return groups.flatMap((group) => group.tracks);
    };
    const { tracks, ...preview } = await this.playlists.preview(
      {
        name:
          input.name ??
          source.name.slice(0, NAME_LIMIT - SUFFIX.length) + SUFFIX,
        uris: input.uris,
        source: source.tracks,
        arrange,
      },
      { signal },
    );
    const unique = new Set(source.tracks.map((track) => track.uri)).size;
    return {
      groups,
      preview: {
        ...preview,
        warnings: [...preview.warnings, ...warnings],
        source_playlist: {
          name: source.name,
          songs: unique,
          repeats_removed: source.tracks.length - unique,
          not_copyable: source.skipped,
        },
        new_songs: groups
          .flatMap((group) => group.tracks)
          .filter((track) => track.is_new).length,
        genres: groups.map((group) => ({
          genre: group.genre,
          songs: group.tracks.length,
        })),
      },
    };
  }

  /**
   * Plans one new playlist per broad genre from saved songs. Each genre gets
   * its own preview, so the user can approve all, some or none of them.
   */
  async plan(
    input: { liked: boolean; playlists: "all" | "none" | string[] },
    signal?: AbortSignal,
  ) {
    const { result, previewIds, expires_at } =
      await this.playlists.previewSaved((cache) => {
        const chosen = input.playlists === "none" ? [] : input.playlists;
        const synced = cache.state();
        const saved = cache.playlistCoverage();
        if ((input.liked && !synced) || (chosen.length > 0 && !saved))
          throw new Error(
            "These songs aren't saved yet. Run sync_library, then retry.",
          );
        if (chosen !== "all") cache.requirePlaylists(chosen);
        const uris = cache.songUris(input.liked, chosen);
        const songs = new Map<string, SavedSong>();
        for (const track of cache.identityTracks()) {
          if (!uris.has(track.uri)) continue;
          const artist = track.artists[0] ?? "";
          // Titles made only of symbols can't be compared, so keep them all.
          const key =
            normalizeName(artist) && normalizeName(track.name)
              ? trackIdentity({ artist, title: track.name })
              : track.uri;
          // Keep the liked release when a song was saved more than once.
          const kept = songs.get(key);
          if (!kept || (track.liked && !kept.liked)) songs.set(key, track);
        }
        const groups = groupByGenre([...songs.values()], genreReader(cache));
        const names = cache.playlistNames();
        return {
          playlists: groups.map(({ genre, tracks }) => ({
            name: genre ?? "Unsorted",
            tracks: tracks.map(({ uri, name, artists, liked }) => ({
              uri,
              name,
              artists,
              source: liked ? ("library" as const) : ("playlist" as const),
            })),
          })),
          result: {
            groups,
            sources: {
              liked_songs: input.liked,
              playlists: chosen === "all" ? names.readable : chosen,
              ...(chosen === "all" ? { not_readable: names.not_readable } : {}),
              liked_songs_synced_at: synced?.completedAt ?? null,
              playlists_synced_at: saved?.last_synced_at ?? null,
            },
            unique_songs: songs.size,
            repeats_merged: uris.size - songs.size,
            artists_not_looked_up: cache.tagCoverage(this.now()).artists
              .unprocessed,
          },
        };
      }, signal);
    const { groups, artists_not_looked_up, ...summary } = result;
    const genres = groups.map(({ genre, tracks }, index) => ({
      genre,
      songs: tracks.length,
      samples: samples(tracks),
      preview_id: previewIds[index],
    }));
    return {
      status: "plan" as const,
      ...summary,
      genres: genres.filter(({ genre }) => genre !== null),
      unsorted: genres.find(({ genre }) => genre === null) ?? null,
      warnings: artists_not_looked_up
        ? [
            `${artists_not_looked_up} artists have not been looked up yet, so their songs may be unsorted. Running pnpm enrich:all in a terminal, then planning again, may place them.`,
          ]
        : [],
      expires_at,
      requires_confirmation: true,
      message:
        "No Spotify changes were made. Show every genre with its size and samples, the unsorted count, and any playlists that could not be read. Then ask which genres to create. Call commit_playlist once for each genre the user explicitly approves; each creates one private playlist with all of its songs. Use get_preview_tracks to show a genre's full song list.",
    };
  }
}
