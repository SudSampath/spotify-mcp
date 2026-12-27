import {
  type ArtistProfile,
  LibraryCache,
  type LibrarySource,
  type LibraryTrack,
} from "../library/cache.js";
import { normalizeTag } from "../library/tags.js";
import {
  ListenBrainzClient,
  ListenBrainzError,
  type SimilarArtist,
} from "../listenbrainz/client.js";
import { MusicBrainzClient, MusicBrainzError } from "../musicbrainz/client.js";
import { artistLookup, cacheKey } from "../musicbrainz/enrichment.js";
import type { PlaylistService, PlaylistTrack } from "../playlist/service.js";
import {
  type CatalogService,
  normalizeName,
  type TrackInput,
  trackIdentity,
} from "../spotify/catalog.js";

/** Tag overlap below this is too weak to suggest an artist on its own. */
const MIN_TAG_OVERLAP = 0.4;
/** Keeps a call well inside the 60-second tool limit Codex uses by default. */
const LOOKUP_DEADLINE_MS = 30_000;
const MAX_SEEDS = 5;

export interface DiscoveryInput {
  tags: string[];
  seeds: TrackInput[];
  playlist_id?: string | undefined;
  source?: LibrarySource | undefined;
  in_playlists?: string[] | undefined;
  limit: number;
  signal?: AbortSignal | undefined;
}

const asInput = (track: PlaylistTrack): TrackInput => ({
  artist: track.artists[0] ?? "",
  title: track.name,
});

/** One example song for each of a playlist's most frequent lead artists. */
function playlistSeeds(
  tracks: PlaylistTrack[],
  chosen: TrackInput[],
): TrackInput[] {
  const used = new Set(chosen.map((seed) => normalizeName(seed.artist)));
  const artists = new Map<string, { count: number; seed: TrackInput }>();
  for (const seed of tracks.map(asInput)) {
    const key = normalizeName(seed.artist);
    if (!key || used.has(key)) continue;
    const entry = artists.get(key) ?? { count: 0, seed };
    entry.count++;
    artists.set(key, entry);
  }
  return [...artists.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, Math.max(0, MAX_SEEDS - chosen.length))
    .map((entry) => entry.seed);
}

interface SeedArtist {
  name: string;
  mbid: string | null;
  tags: Map<string, number>;
  found_in: "library" | "musicbrainz";
}

const weights = (tags: { name: string; count: number }[]) =>
  new Map(tags.map((tag) => [normalizeTag(tag.name), tag.count]));

/** Cosine similarity of two tag profiles, from 0 to 1. */
function overlap(left: Map<string, number>, right: Map<string, number>) {
  let shared = 0;
  for (const [tag, count] of left) shared += count * (right.get(tag) ?? 0);
  const size = (tags: Map<string, number>) => Math.hypot(...tags.values()) || 1;
  return shared / (size(left) * size(right));
}

// Listening scores fall off steeply, so the root keeps them comparable with
// tag overlap and lets artists supported by both signals rank first.
const strength = (value: { shared: number; listening: number }) =>
  value.shared + Math.sqrt(value.listening);

const topTags = (tags: Map<string, number>, limit: number) =>
  [...tags]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([tag]) => tag);

export class DiscoveryService {
  private readonly musicbrainz: MusicBrainzClient;
  private readonly listenbrainz: ListenBrainzClient;
  private readonly openCache: () => Promise<LibraryCache>;
  private readonly playlists: PlaylistService | undefined;
  private readonly now: () => number;

  constructor(
    private readonly catalog: CatalogService,
    options: {
      musicbrainz?: MusicBrainzClient | undefined;
      listenbrainz?: ListenBrainzClient | undefined;
      openCache?: (() => Promise<LibraryCache>) | undefined;
      playlists?: PlaylistService | undefined;
      now?: () => number;
    } = {},
  ) {
    // A chat tool needs an answer soon, so retry often instead of backing off.
    this.musicbrainz =
      options.musicbrainz ?? new MusicBrainzClient({ maxBackoffMs: 1_500 });
    this.listenbrainz = options.listenbrainz ?? new ListenBrainzClient();
    this.openCache = options.openCache ?? (() => LibraryCache.open());
    this.playlists = options.playlists;
    this.now = options.now ?? Date.now;
  }

  /** Finds each example artist's style data, keyed by normalized name. */
  private async seedArtists(
    cache: LibraryCache,
    names: string[],
    profiles: ArtistProfile[],
    warnings: string[],
    signal?: AbortSignal,
  ): Promise<Map<string, SeedArtist>> {
    const artists = new Map<string, SeedArtist>();
    const outside = new Map<string, { id: string; name: string }>();
    for (const name of names) {
      const key = normalizeName(name);
      if (artists.has(key) || outside.has(key)) continue;
      const known = profiles.find(
        (profile) =>
          normalizeName(profile.name) === key && profile.tags.length > 0,
      );
      if (known) {
        artists.set(key, {
          name: known.name,
          mbid: known.mbid,
          tags: weights(known.tags),
          found_in: "library",
        });
        continue;
      }
      const { results } = await this.catalog.search(name, "artist", 5, signal);
      const match = results.find((item) => normalizeName(item.name) === key);
      const id = match?.uri.split(":")[2];
      if (match && id) outside.set(key, { id, name: match.name });
    }
    // MusicBrainz is often busy: ask once for all, and keep what it returns.
    const due = [...outside.values()].filter(
      ({ id }) => !cache.readTagLookup(cacheKey(id), this.now()),
    );
    if (due.length) {
      const deadline = AbortSignal.timeout(LOOKUP_DEADLINE_MS);
      try {
        const found = await this.musicbrainz.getArtists(
          due.map(({ id }) => id),
          signal ? AbortSignal.any([signal, deadline]) : deadline,
        );
        for (const artist of due)
          cache.saveTagLookup(
            artistLookup(artist, found.get(artist.id), this.now()),
          );
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof MusicBrainzError) && !deadline.aborted)
          throw error;
        warnings.push(
          "MusicBrainz is busy, so some example artists could not be looked up. Try again shortly.",
        );
      }
    }
    for (const [key, { id, name }] of outside) {
      const lookup = cache.readTagLookup(cacheKey(id), this.now());
      if (lookup && !lookup.notFound)
        artists.set(key, {
          name,
          mbid: lookup.sourceUrl.split("/artist/")[1] ?? null,
          tags: weights(lookup.tags),
          found_in: "musicbrainz",
        });
    }
    return artists;
  }

  async discover(input: DiscoveryInput) {
    const playlist =
      input.playlist_id && this.playlists
        ? await this.playlists.allTracks(input.playlist_id, input.signal)
        : null;
    const examples = playlist
      ? [...input.seeds, ...playlistSeeds(playlist.tracks, input.seeds)]
      : input.seeds;
    const cache = await this.openCache();
    try {
      cache.requirePlaylists(input.in_playlists ?? []);
      const warnings: string[] = [];
      const synced = cache.state();
      if (!synced)
        warnings.push("Run sync_library to enable library matching.");
      else if (!cache.playlistCoverage())
        warnings.push(
          "Playlists are not saved yet, so only Liked Songs were searched. Run sync_library to include them.",
        );
      const tags = [
        ...new Map(input.tags.map((tag) => [normalizeTag(tag), tag])).values(),
      ];
      const profiles = cache.artistProfiles();
      const artists = await this.seedArtists(
        cache,
        examples.map((seed) => seed.artist),
        profiles,
        warnings,
        input.signal,
      );
      const seeds = examples.map((seed) => {
        const artist = artists.get(normalizeName(seed.artist));
        if (!artist)
          warnings.push(`No style data was found for ${seed.artist}.`);
        return {
          artist: seed.artist,
          ...(seed.title ? { title: seed.title } : {}),
          artist_found_in: artist?.found_in ?? null,
          artist_tags: artist ? topTags(artist.tags, 5) : [],
        };
      });

      // Several examples by similar artists reinforce each other.
      const similar = new Map<string, SimilarArtist>();
      for (const artist of artists.values()) {
        if (!artist.mbid) continue;
        try {
          for (const found of await this.listenbrainz.similarArtists(
            artist.mbid,
            input.signal,
          ))
            similar.set(found.mbid, {
              ...found,
              score:
                (similar.get(found.mbid)?.score ?? 0) +
                found.score / artists.size,
            });
        } catch (error) {
          if (!(error instanceof ListenBrainzError)) throw error;
          if (!warnings.includes(error.message)) warnings.push(error.message);
        }
      }
      const results: ReturnType<typeof suggestion>[] = [];
      const seen = new Set<string>();
      const seedTracks = new Set(
        [...input.seeds, ...(playlist?.tracks.map(asInput) ?? [])].map(
          trackIdentity,
        ),
      );
      const add = (track: LibraryTrack, reason: object) => {
        const identity = trackIdentity({
          artist: track.artists[0]?.name ?? "",
          title: track.title,
        });
        // Skips the examples, the source playlist, and repeat releases of one song.
        if (seen.has(identity) || seedTracks.has(identity)) return false;
        seen.add(identity);
        results.push(suggestion(track, tags, reason));
        return true;
      };
      const filter = {
        tags,
        offset: 0,
        source: input.source,
        in_playlists: input.in_playlists,
      };
      // Named artists count as examples even when they have no style data.
      const seedNames = new Set(
        examples.map((seed) => normalizeName(seed.artist)),
      );
      const isNamed = (profile: ArtistProfile) =>
        seedNames.has(normalizeName(profile.name));
      if (artists.size || profiles.some(isNamed)) {
        const seedMbids = new Set(
          [...artists.values()].map((artist) => artist.mbid),
        );
        const ranked = profiles
          .map((profile) => {
            const own = weights(profile.tags);
            const shared = Math.max(
              0,
              ...[...artists.values()].map((seed) => overlap(seed.tags, own)),
            );
            const listening = profile.mbid
              ? (similar.get(profile.mbid)?.score ?? 0)
              : 0;
            const isSeed =
              isNamed(profile) ||
              (profile.mbid !== null && seedMbids.has(profile.mbid));
            return { profile, shared, listening, isSeed };
          })
          .filter(
            (value) =>
              value.isSeed ||
              value.listening > 0 ||
              value.shared >= MIN_TAG_OVERLAP,
          )
          .sort(
            (a, b) =>
              Number(b.isSeed) - Number(a.isSeed) || strength(b) - strength(a),
          );
        const perArtist = Math.max(2, Math.ceil(input.limit / 8));
        const counts = new Map<string, number>();
        const seedTags = new Set(
          [...artists.values()].flatMap((seed) => [...seed.tags.keys()]),
        );
        for (const { profile, shared, listening, isSeed } of ranked) {
          if (results.length >= input.limit) break;
          for (const track of cache.query(
            { ...filter, artist_id: profile.id, limit: 50 },
            this.now(),
          ).tracks) {
            if (results.length >= input.limit) break;
            // Collaborators rank separately, so also cap by the lead artist.
            const names = new Set([
              profile.name,
              track.artists[0]?.name ?? profile.name,
            ]);
            if ([...names].some((name) => (counts.get(name) ?? 0) >= perArtist))
              continue;
            if (
              add(track, {
                matched_artist: profile.name,
                example_artist: isSeed,
                shared_tags: topTags(
                  new Map(
                    [...weights(profile.tags)].filter(([tag]) =>
                      seedTags.has(tag),
                    ),
                  ),
                  4,
                ),
                tag_overlap: Math.round(shared * 100) / 100,
                listening_similarity: Math.round(listening * 100) / 100,
              })
            )
              for (const name of names)
                counts.set(name, (counts.get(name) ?? 0) + 1);
          }
        }
      } else if (tags.length) {
        for (const track of cache.query(
          { ...filter, limit: input.limit * 2 },
          this.now(),
        ).tracks)
          if (results.length < input.limit) add(track, {});
      }

      const owned = new Set(profiles.map((profile) => profile.mbid));
      const missing = input.limit - results.length;
      return {
        status: missing > 0 ? ("partial" as const) : ("complete" as const),
        results,
        requested_limit: input.limit,
        ...(playlist
          ? {
              playlist: {
                name: playlist.name,
                tracks_left_out: playlist.tracks.length,
              },
            }
          : {}),
        seeds,
        similar_artists_not_in_library: [...similar.values()]
          .filter((artist) => !owned.has(artist.mbid))
          .sort((a, b) => b.score - a.score)
          .slice(0, 15)
          .map((artist) => artist.name),
        ...(missing > 0
          ? {
              next_step: `${missing} more tracks are needed. Suggest real songs that fit, for example by the similar artists listed, and verify them with resolve_tracks before using them.`,
            }
          : {}),
        warnings,
        coverage: {
          library_synced_at: synced?.completedAt ?? null,
          ...cache.tagCoverage(this.now()),
        },
        sources: [
          { name: "MusicBrainz", url: "https://musicbrainz.org" },
          { name: "ListenBrainz", url: "https://listenbrainz.org" },
        ],
        note: "Matches rest on the artist's community tags and shared listening, not on measured audio, tempo or BPM. A track may not sound like its artist's usual style.",
      };
    } finally {
      cache.close();
    }
  }
}

function suggestion(track: LibraryTrack, tags: string[], reason: object) {
  const wanted = tags.map(normalizeTag);
  const matching = track.tags.filter((tag) =>
    wanted.some((value) => tag.normalized.includes(value)),
  );
  return {
    uri: track.uri,
    title: track.title,
    artists: track.artists.map((artist) => artist.name),
    year: track.year,
    source: track.liked ? ("library" as const) : ("playlist" as const),
    playlists: track.playlists,
    tags: (matching.length ? matching : track.tags).slice(0, 4).map((tag) => ({
      name: tag.name,
      source: tag.source,
      level: tag.level,
      stale: tag.stale,
    })),
    ...reason,
  };
}
