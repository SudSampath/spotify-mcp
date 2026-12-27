import { z } from "zod";

// An experimental, public ListenBrainz dataset. Callers must tolerate failure.
const ENDPOINT = "https://labs.api.listenbrainz.org/similar-artists/json";
const ALGORITHM =
  "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";
const USER_AGENT =
  "spotify-mcp/0.1.0 ( https://github.com/SudSampath/spotify-mcp )";

const responseSchema = z.array(
  z.object({
    artist_mbid: z.uuid(),
    name: z.string(),
    score: z.number().nonnegative(),
  }),
);

export interface SimilarArtist {
  mbid: string;
  name: string;
  /** Relative to the closest artist, from 0 to 1. */
  score: number;
}

export class ListenBrainzError extends Error {
  override readonly name = "ListenBrainzError";
}

export class ListenBrainzClient {
  private readonly fetch: typeof globalThis.fetch;
  private readonly saved = new Map<string, SimilarArtist[]>();

  constructor(options: { fetch?: typeof globalThis.fetch } = {}) {
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  /** Artists often played in the same listening sessions, closest first. */
  async similarArtists(
    mbid: string,
    signal?: AbortSignal,
  ): Promise<SimilarArtist[]> {
    const saved = this.saved.get(mbid);
    if (saved) return saved;
    const timeout = AbortSignal.timeout(10_000);
    let body: unknown;
    try {
      const response = await this.fetch(
        `${ENDPOINT}?${new URLSearchParams({ artist_mbids: mbid, algorithm: ALGORITHM })}`,
        {
          method: "GET",
          headers: { Accept: "application/json", "User-Agent": USER_AGENT },
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
      );
      if (response.ok) body = await response.json();
    } catch {
      signal?.throwIfAborted();
    }
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success)
      throw new ListenBrainzError(
        "ListenBrainz similar artists are unavailable right now.",
      );
    const rows = parsed.data
      .filter((row) => row.artist_mbid !== mbid)
      .sort((a, b) => b.score - a.score);
    const top = rows[0]?.score || 1;
    const similar = rows.map((row) => ({
      mbid: row.artist_mbid,
      name: row.name,
      score: Math.round((row.score / top) * 1_000) / 1_000,
    }));
    this.saved.set(mbid, similar);
    return similar;
  }
}
