import type { LibraryCache } from "../library/cache.js";
import { broadGenre } from "../library/genres.js";
import { MusicBrainzClient } from "../musicbrainz/client.js";
import { cacheKey, lookUpArtists } from "../musicbrainz/enrichment.js";
import type { PlaylistService } from "./service.js";
import type { PreviewTrack } from "./store.js";

/** More than this is too long to show in full for approval. */
export const MAX_SORTED_TRACKS = 1_000;
const NAME_LIMIT = 100;
const SUFFIX = " (sorted)";

/** A song to sort, with what is needed to find its genre. */
export interface SortableTrack extends PreviewTrack {
  artist_ids: (string | null)[];
  is_new: boolean;
}

export interface GenreGroup {
  /** Null when no credited artist has a known genre. */
  genre: string | null;
  tracks: SortableTrack[];
}

/** Largest genre first, songs without one last, otherwise in the given order. */
export function groupByGenre(
  tracks: SortableTrack[],
  genreOf: (artistId: string) => string | null,
): GenreGroup[] {
  const groups = new Map<string | null, SortableTrack[]>();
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
      const genres = new Map<string, string | null>();
      const genreOf = (id: string) => {
        if (!genres.has(id))
          genres.set(
            id,
            broadGenre(cache.readTagLookup(cacheKey(id), 0)?.tags ?? []),
          );
        return genres.get(id) ?? null;
      };
      groups = groupByGenre(tracks, genreOf);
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
}
