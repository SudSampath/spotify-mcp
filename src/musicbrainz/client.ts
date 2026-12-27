import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const ENDPOINT = "https://musicbrainz.org/ws/2/";
const SPOTIFY_ARTIST = "https://open.spotify.com/artist/";
/** MusicBrainz accepts at most 100 resource parameters per URL lookup. */
export const LINK_BATCH = 100;
const TAG_BATCH = 50;
const DEFAULT_CONTACT = "https://github.com/SudSampath/spotify-mcp";

const tagsSchema = z
  .array(z.object({ name: z.string(), count: z.number() }))
  .default([]);
const urlSchema = z.object({
  resource: z.string(),
  relations: z
    .array(z.object({ artist: z.object({ id: z.uuid() }).optional() }))
    .default([]),
});
const urlListSchema = z.object({ urls: z.array(urlSchema) });
const artistSchema = z.object({ id: z.uuid(), tags: tagsSchema });
const searchSchema = z.object({ artists: z.array(artistSchema) });

export interface MusicBrainzTag {
  name: string;
  count: number;
}
export interface MusicBrainzArtist {
  ids: string[];
  tags: MusicBrainzTag[];
}

export class MusicBrainzError extends Error {
  override readonly name = "MusicBrainzError";
  constructor(status?: number) {
    super(
      `MusicBrainz request failed${status === undefined ? "" : ` (HTTP ${status})`}. ${status === undefined || status === 429 || status >= 500 ? "The server may be busy. Rerun later to resume." : "Check the request and try again."}`,
    );
  }
}

interface ClientOptions {
  fetch?: typeof globalThis.fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  maxRetries?: number;
  minIntervalMs?: number;
  maxBackoffMs?: number;
  /** URL or email MusicBrainz can use to reach the maintainer. */
  contact?: string | undefined;
}

export class MusicBrainzClient {
  requests = 0;
  private readonly fetch: typeof globalThis.fetch;
  private readonly sleep: ClientOptions["sleep"];
  private readonly now: () => number;
  private readonly maxRetries: number;
  private readonly minInterval: number;
  private readonly maxBackoff: number;
  private readonly userAgent: string;
  private nextStart = 0;

  constructor(options: ClientOptions = {}) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.sleep = options.sleep;
    this.now = options.now ?? Date.now;
    this.maxRetries = options.maxRetries ?? 8;
    this.minInterval = options.minIntervalMs ?? 1_100;
    this.maxBackoff = options.maxBackoffMs ?? 30_000;
    const contact =
      options.contact?.replace(/[^\x21-\x7e]/g, "") || DEFAULT_CONTACT;
    this.userAgent = `spotify-mcp/0.1.0 ( ${contact} )`;
  }

  /**
   * Finds artists by their Spotify link, so identity is never guessed from a
   * name. Spotify IDs missing from the result have no link in MusicBrainz.
   */
  async getArtists(
    spotifyIds: string[],
    signal?: AbortSignal,
  ): Promise<Map<string, MusicBrainzArtist>> {
    if (spotifyIds.length === 0) return new Map();
    if (spotifyIds.length > LINK_BATCH)
      throw new Error(`Look up at most ${LINK_BATCH} artists at once.`);
    const query = new URLSearchParams({ inc: "artist-rels", fmt: "json" });
    for (const id of spotifyIds) query.append("resource", SPOTIFY_ARTIST + id);
    const body = await this.request("url", query, signal);
    // One resource returns a bare URL (or 404); several return a list.
    const urls =
      body === null
        ? []
        : spotifyIds.length === 1
          ? [urlSchema.parse(body)]
          : urlListSchema.parse(body).urls;
    const links = new Map<string, string[]>();
    for (const url of urls) {
      const ids = url.relations.flatMap((value) => value.artist?.id ?? []);
      if (ids.length && url.resource.startsWith(SPOTIFY_ARTIST))
        links.set(url.resource.slice(SPOTIFY_ARTIST.length), [...new Set(ids)]);
    }
    const tags = await this.getTags([...new Set([...links.values()].flat())], {
      signal,
    });
    return new Map(
      [...links].map(([spotifyId, ids]) => {
        const merged = new Map<string, number>();
        for (const tag of ids.flatMap((id) => tags.get(id) ?? []))
          merged.set(tag.name, Math.max(tag.count, merged.get(tag.name) ?? 0));
        return [
          spotifyId,
          {
            ids,
            tags: [...merged]
              .filter(([, count]) => count > 0)
              .map(([name, count]) => ({ name, count }))
              .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)),
          },
        ];
      }),
    );
  }

  private async getTags(
    ids: string[],
    options: { signal?: AbortSignal | undefined },
  ): Promise<Map<string, MusicBrainzTag[]>> {
    const found = new Map<string, MusicBrainzTag[]>();
    for (let index = 0; index < ids.length; index += TAG_BATCH) {
      const batch = ids.slice(index, index + TAG_BATCH);
      const body = await this.request(
        "artist",
        new URLSearchParams({
          query: `arid:(${batch.join(" OR ")})`,
          limit: "100",
          fmt: "json",
        }),
        options.signal,
      );
      for (const artist of searchSchema.parse(body).artists)
        found.set(artist.id, artist.tags);
      // The search index can lag behind the database, so check gaps directly.
      for (const id of batch.filter((value) => !found.has(value))) {
        const artist = await this.request(
          `artist/${id}`,
          new URLSearchParams({ inc: "tags", fmt: "json" }),
          options.signal,
        );
        found.set(id, artist === null ? [] : artistSchema.parse(artist).tags);
      }
    }
    return found;
  }

  private async pause(milliseconds: number, signal?: AbortSignal) {
    if (this.sleep) await this.sleep(milliseconds);
    else await delay(milliseconds, undefined, signal ? { signal } : undefined);
    signal?.throwIfAborted();
  }

  /** Returns null for HTTP 404. */
  private async request(
    path: string,
    query: URLSearchParams,
    signal?: AbortSignal,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      // Reserve a slot before waiting so overlapping calls stay paced.
      const start = Math.max(this.now(), this.nextStart);
      this.nextStart = start + this.minInterval;
      if (start > this.now()) await this.pause(start - this.now(), signal);
      this.requests++;
      const timeout = AbortSignal.timeout(30_000);
      let status: number | undefined;
      let retryAfter = 0;
      try {
        const response = await this.fetch(`${ENDPOINT}${path}?${query}`, {
          method: "GET",
          headers: { Accept: "application/json", "User-Agent": this.userAgent },
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (response.ok) return await response.json();
        status = response.status;
        retryAfter = Number(response.headers.get("Retry-After")) * 1_000 || 0;
        await response.body?.cancel();
      } catch {
        signal?.throwIfAborted();
      }
      if (status === 404) return null;
      const transient = status === undefined || status === 429 || status >= 500;
      if (!transient || attempt >= this.maxRetries)
        throw new MusicBrainzError(status);
      await this.pause(
        Math.max(retryAfter, Math.min(2_000 * 2 ** attempt, this.maxBackoff)),
        signal,
      );
    }
  }
}
