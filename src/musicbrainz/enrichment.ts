import { randomUUID } from "node:crypto";
import { LibraryCache } from "../library/cache.js";
import { normalizeTag, type TagLookup } from "../library/tags.js";
import {
  LINK_BATCH,
  type MusicBrainzArtist,
  MusicBrainzClient,
  MusicBrainzError,
} from "./client.js";

const ARTIST_URL = "https://musicbrainz.org/artist/";
const DAY = 24 * 60 * 60 * 1_000;
const POSITIVE_TTL = 90 * DAY;
const EMPTY_TTL = 30 * DAY;
/** Keeps a call well inside the 60-second tool limit Codex uses by default. */
const LOOKUP_DEADLINE_MS = 30_000;

export interface ArtistTaggingProgress {
  processed: number;
  total: number;
  requests: number;
}

/** Tags every library artist, saving each batch so a rerun can resume. */
export async function tagLibraryArtists(
  options: {
    client?: MusicBrainzClient;
    openCache?: () => Promise<LibraryCache>;
    now?: () => number;
    signal?: AbortSignal | undefined;
    onProgress?: (progress: ArtistTaggingProgress) => void;
  } = {},
) {
  const client = options.client ?? new MusicBrainzClient();
  const now = options.now ?? Date.now;
  const cache = await (options.openCache ?? (() => LibraryCache.open()))();
  const owner = randomUUID();
  let acquired = false;
  try {
    if (!cache.state())
      return {
        status: "needs_sync" as const,
        message: "Run sync_library before tagging the library.",
      };
    cache.acquireSync(owner);
    acquired = true;
    cache.linkKnownArtistTags();
    const artists = cache.enrichmentArtists();
    const due = artists.filter(
      (artist) => !cache.readTagLookup(cacheKey(artist.id), now()),
    );
    const outcomes = { tagged: 0, untagged: 0, not_found: 0 };
    for (let index = 0; index < due.length; index += LINK_BATCH) {
      const batch = due.slice(index, index + LINK_BATCH);
      const found = await client.getArtists(
        batch.map((artist) => artist.id),
        options.signal,
      );
      const fetchedAt = now();
      for (const artist of batch) {
        const match = found.get(artist.id);
        const tags = match?.tags ?? [];
        outcomes[match ? (tags.length ? "tagged" : "untagged") : "not_found"]++;
        const lookup = artistLookup(artist, match, fetchedAt);
        cache.saveTagLookup(lookup);
        cache.linkArtistTags(artist.id, lookup.key);
      }
      options.onProgress?.({
        processed: artists.length - due.length + index + batch.length,
        total: artists.length,
        requests: client.requests,
      });
    }
    return {
      status: "complete" as const,
      artists: artists.length,
      already_fresh: artists.length - due.length,
      looked_up: outcomes,
      requests_made: client.requests,
      coverage: cache.tagCoverage(now()),
    };
  } finally {
    if (acquired) cache.releaseSync(owner);
    cache.close();
  }
}

/**
 * Looks up and saves artists for a tool call that is waiting. Returns false
 * when MusicBrainz was too busy to answer for all of them.
 */
export async function lookUpArtists(
  cache: LibraryCache,
  client: MusicBrainzClient,
  due: { id: string; name: string }[],
  options: { now: () => number; signal?: AbortSignal | undefined },
): Promise<boolean> {
  const { now, signal } = options;
  const deadline = AbortSignal.timeout(LOOKUP_DEADLINE_MS);
  try {
    for (let index = 0; index < due.length; index += LINK_BATCH) {
      const batch = due.slice(index, index + LINK_BATCH);
      const found = await client.getArtists(
        batch.map(({ id }) => id),
        signal ? AbortSignal.any([signal, deadline]) : deadline,
      );
      for (const artist of batch)
        cache.saveTagLookup(artistLookup(artist, found.get(artist.id), now()));
    }
    return true;
  } catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof MusicBrainzError) && !deadline.aborted) throw error;
    return false;
  } finally {
    if (due.length) cache.linkKnownArtistTags();
  }
}

export function cacheKey(spotifyArtistId: string): string {
  return `musicbrainz:artist:${spotifyArtistId}`;
}

/** Builds the cache row for one artist; no match is recorded as not found. */
export function artistLookup(
  artist: { id: string; name: string },
  match: MusicBrainzArtist | undefined,
  fetchedAt: number,
): TagLookup {
  const tags = match?.tags ?? [];
  return {
    key: cacheKey(artist.id),
    artist: artist.name,
    tags: tags.map((tag) => ({
      ...tag,
      normalized: normalizeTag(tag.name),
      url: `https://musicbrainz.org/tag/${encodeURIComponent(tag.name)}`,
    })),
    sourceUrl: match
      ? `${ARTIST_URL}${match.ids[0]}`
      : "https://musicbrainz.org",
    fetchedAt,
    expiresAt: fetchedAt + (tags.length ? POSITIVE_TTL : EMPTY_TTL),
    notFound: !match,
  };
}
