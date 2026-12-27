import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  LOGIN_REQUIRED_MESSAGE,
  LoginRequiredError,
  SpotifyConfigError,
} from "../auth/errors.js";
import { type CachedPlaylist, LibraryCache } from "../library/cache.js";
import { trackIdentity } from "../spotify/catalog.js";
import { SpotifyApiError, type SpotifyClient } from "../spotify/client.js";
import type { SortableTrack } from "./sort.js";
import type {
  CommitResult,
  PlaylistPreview,
  PreviewStore,
  PreviewTrack,
  StoredPreview,
} from "./store.js";

const idPattern = /^[A-Za-z0-9]{22}$/;
const uriPattern = /^spotify:track:([A-Za-z0-9]{22})$/;
const ownerSchema = z.object({ id: z.string().min(1) });
const countSchema = z.object({ total: z.number().int().nonnegative() });
const playlistSchema = z.object({
  id: z.string().regex(idPattern),
  name: z.string(),
  owner: ownerSchema,
  collaborative: z.boolean().default(false),
  public: z.boolean().nullable().optional(),
  description: z.string().nullable().optional(),
  snapshot_id: z.string().nullish(),
  items: countSchema.optional(),
  tracks: countSchema.optional(),
});
const trackSchema = z.object({
  uri: z.string(),
  name: z.string(),
  artists: z
    .array(z.object({ id: z.string().nullish(), name: z.string() }))
    .min(1),
  is_local: z.boolean().optional(),
  is_playable: z.boolean().optional(),
});
const playlistItemSchema = z.object({
  added_at: z.iso.datetime({ offset: true }).nullish().catch(null),
  is_local: z.boolean().optional(),
  item: z.object({
    type: z.literal("track"),
    uri: z.string().regex(uriPattern),
    name: z.string(),
    artists: z
      .array(z.object({ id: z.string().nullish(), name: z.string() }))
      .min(1),
    album: z
      .object({
        name: z.string().nullish(),
        release_date: z.string().nullish(),
      })
      .optional(),
  }),
});
const itemPageSchema = z.object({
  items: z.array(z.unknown()),
  total: z.number().int().nonnegative(),
  next: z.string().nullable(),
});
const ITEM_PAGE = 100;
const PREVIEW_TTL_MS = 30 * 60 * 1_000;
const ITEM_FIELDS =
  "total,next,items(added_at,is_local,item(type,uri,name,artists(id,name),album(name,release_date)))";
class PlaylistUnreadableError extends Error {
  constructor() {
    super(
      "Spotify only allows reading songs in playlists you own or collaborate on. This isn't one of them.",
    );
  }
}

export interface PlaylistTrack {
  uri: string;
  name: string;
  artists: string[];
  artist_ids: (string | null)[];
  album: string;
  year: number | null;
  added_at: string | null;
}

/** Enough to keep a first sync quick without crowding Spotify's rate limit. */
const PLAYLIST_READERS = 3;

const playlistUrl = (id: string) => `https://open.spotify.com/playlist/${id}`;
type Options = {
  signal?: AbortSignal | undefined;
  onProgress?: ((added: number, total: number) => Promise<void>) | undefined;
};
type PreviewInput = {
  name?: string;
  description?: string;
  public?: boolean;
  playlist_id?: string;
  uris: string[];
  /** Songs a new playlist starts from; uris are the additions to them. */
  source?: PlaylistTrack[];
  arrange?: (
    tracks: SortableTrack[],
    cache: LibraryCache,
  ) => Promise<SortableTrack[]>;
};

function safeError(error: unknown): string {
  if (
    error instanceof LoginRequiredError ||
    error instanceof SpotifyConfigError
  )
    return LOGIN_REQUIRED_MESSAGE;
  if (error instanceof SpotifyApiError)
    return `Spotify rejected the request (HTTP ${error.status}).`;
  return "Spotify did not return a confirmed response. Check your account before preparing another preview.";
}

function processAlive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class PlaylistService {
  constructor(
    private readonly client: SpotifyClient,
    private readonly openCache: () => Promise<LibraryCache> = () =>
      LibraryCache.open(),
    private readonly now: () => number = Date.now,
  ) {}

  private async account(signal?: AbortSignal): Promise<string> {
    return ownerSchema.parse(await this.client.request("/me", { signal })).id;
  }

  private async editable(id: string, account: string, signal?: AbortSignal) {
    const playlist = playlistSchema.parse(
      await this.client.request(`/playlists/${id}`, { signal }),
    );
    if (playlist.id !== id)
      throw new Error("Spotify returned a different playlist identity.");
    if (playlist.owner.id !== account && !playlist.collaborative)
      throw new Error(
        "This playlist cannot be edited: you do not own it and it is not collaborative.",
      );
    if (playlist.owner.id !== account) {
      let next: string | null = "/me/playlists?limit=50";
      const visited = new Set<string>();
      let listed = false;
      while (next && visited.size < 100) {
        if (visited.has(next))
          throw new Error("Spotify returned a repeated playlist page.");
        visited.add(next);
        const page: { items: { id: string }[]; next: string | null } = z
          .object({
            items: z.array(z.object({ id: z.string() })),
            next: z.string().nullable(),
          })
          .parse(await this.client.request(next, { signal }));
        if (page.items.some((value) => value.id === id)) {
          listed = true;
          break;
        }
        next = page.next;
      }
      if (!listed)
        throw new Error(
          "This collaborative playlist is not in your current user's playlists; edit access cannot be verified.",
        );
    }
    return playlist;
  }

  async list(limit = 20, offset = 0, signal?: AbortSignal) {
    const account = await this.account(signal);
    const page = z
      .object({
        items: z.array(z.unknown()),
        total: z.number().int().nonnegative(),
        next: z.string().nullable(),
      })
      .parse(
        await this.client.request(
          `/me/playlists?${new URLSearchParams({ limit: String(limit), offset: String(offset) })}`,
          { signal },
        ),
      );
    const playlists = page.items.flatMap((value) => {
      const parsed = playlistSchema.safeParse(value);
      if (!parsed.success) return [];
      const item = parsed.data;
      return [
        {
          id: item.id,
          name: item.name,
          track_count: item.items?.total ?? item.tracks?.total ?? null,
          owned: item.owner.id === account,
          collaborative: item.collaborative,
          public: item.public ?? null,
          url: playlistUrl(item.id),
        },
      ];
    });
    return {
      playlists,
      total: page.total,
      limit,
      offset,
      next_offset: page.next ? offset + page.items.length : null,
      skipped: page.items.length - playlists.length,
    };
  }

  /** Rejects playlists Spotify won't share instead of reporting them empty. */
  private async readable(id: string, signal?: AbortSignal) {
    const account = await this.account(signal);
    const playlist = playlistSchema.parse(
      await this.client.request(`/playlists/${id}`, { signal }),
    );
    if (playlist.owner.id !== account && !playlist.collaborative)
      throw new PlaylistUnreadableError();
    return playlist;
  }

  private async page(
    id: string,
    limit: number,
    offset: number,
    signal?: AbortSignal,
  ) {
    let body: unknown;
    try {
      body = await this.client.request(
        `/playlists/${id}/items?${new URLSearchParams({ limit: String(limit), offset: String(offset), fields: ITEM_FIELDS })}`,
        { signal },
      );
    } catch (error) {
      if (error instanceof SpotifyApiError && error.status === 403)
        throw new PlaylistUnreadableError();
      throw error;
    }
    const page = itemPageSchema.parse(body);
    const tracks = page.items.flatMap((value): PlaylistTrack[] => {
      const parsed = playlistItemSchema.safeParse(value);
      // Podcasts, local files and removed songs have no usable track.
      if (!parsed.success || parsed.data.is_local) return [];
      const { uri, name, artists, album } = parsed.data.item;
      const year = album?.release_date?.match(/^\d{4}/)?.[0];
      return [
        {
          uri,
          name,
          artists: artists.map((artist) => artist.name),
          artist_ids: artists.map((artist) => artist.id ?? null),
          album: album?.name ?? "",
          year: year ? Number(year) : null,
          added_at: parsed.data.added_at ?? null,
        },
      ];
    });
    return {
      tracks,
      total: page.total,
      skipped: page.items.length - tracks.length,
      next_offset:
        page.next && page.items.length ? offset + page.items.length : null,
    };
  }

  /** Reads one page, marking songs that are also in Liked Songs. */
  async tracks(
    id: string,
    limit = ITEM_PAGE,
    offset = 0,
    signal?: AbortSignal,
  ) {
    const playlist = await this.readable(id, signal);
    const page = await this.page(id, limit, offset, signal);
    const cache = await this.openCache();
    try {
      return {
        playlist: { id, name: playlist.name, url: playlistUrl(id) },
        ...page,
        limit,
        offset,
        tracks: page.tracks.map((track) => ({
          ...track,
          liked: cache.hasTrack(track.uri),
        })),
      };
    } finally {
      cache.close();
    }
  }

  /** Reads every song in a playlist, in playlist order. */
  async allTracks(id: string, signal?: AbortSignal) {
    const { name } = await this.readable(id, signal);
    return { name, ...(await this.contents(id, signal)) };
  }

  /**
   * Saves the songs in every playlist the user can read. Everything is read
   * before anything is saved, so a failed sync keeps the previous data.
   */
  async sync(options: Options = {}) {
    const cache = await this.openCache();
    const owner = randomUUID();
    let acquired = false;
    try {
      cache.acquireSync(owner);
      acquired = true;
      const account = await this.account(options.signal);
      const listed = (
        await this.client.getAll<unknown>("/me/playlists?limit=50")
      ).flatMap((value) => {
        const parsed = playlistSchema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      });
      const known = cache.playlistSnapshots();
      const saved = new Map<string, CachedPlaylist>();
      const queue: CachedPlaylist[] = [];
      for (const item of listed) {
        const snapshot = item.snapshot_id ?? null;
        const playlist: CachedPlaylist = {
          id: item.id,
          name: item.name,
          snapshot,
          readable: item.owner.id === account || item.collaborative,
          tracks: null,
        };
        saved.set(item.id, playlist);
        const unchanged = snapshot !== null && known.get(item.id) === snapshot;
        if (playlist.readable && !unchanged) queue.push(playlist);
      }
      const updated = queue.length;
      let done = 0;
      const read = async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          options.signal?.throwIfAborted();
          try {
            const { tracks } = await this.contents(next.id, options.signal);
            next.tracks = tracks.flatMap((track) => {
              const artists = track.artists.flatMap((name, index) => {
                const id = track.artist_ids[index];
                return id ? [{ id, name }] : [];
              });
              return artists.length
                ? [
                    {
                      uri: track.uri,
                      id: track.uri.split(":")[2] ?? "",
                      title: track.name,
                      album: track.album,
                      year: track.year,
                      addedAt: new Date(track.added_at ?? 0).toISOString(),
                      artists,
                    },
                  ]
                : [];
            });
          } catch (error) {
            if (!(error instanceof PlaylistUnreadableError)) throw error;
            next.readable = false;
          }
          await options.onProgress?.(++done, updated);
        }
      };
      await Promise.all(Array.from({ length: PLAYLIST_READERS }, read));
      options.signal?.throwIfAborted();
      const playlists = [...saved.values()];
      cache.savePlaylists(playlists, new Date(this.now()).toISOString());
      return {
        status: "complete" as const,
        updated,
        ...cache.playlistCoverage(),
        not_readable_names: playlists
          .filter((playlist) => !playlist.readable)
          .map((playlist) => playlist.name),
      };
    } finally {
      if (acquired) cache.releaseSync(owner);
      cache.close();
    }
  }

  private async contents(id: string, signal?: AbortSignal) {
    const tracks: PlaylistTrack[] = [];
    let skipped = 0;
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await this.page(id, ITEM_PAGE, offset, signal);
      tracks.push(...page.tracks);
      skipped += page.skipped;
      offset = page.next_offset;
    }
    return { tracks, skipped };
  }

  async preview(input: PreviewInput, options: Options = {}) {
    const account = await this.account(options.signal);
    const target = input.playlist_id
      ? await this.editable(input.playlist_id, account, options.signal)
      : null;
    const present = target
      ? (await this.contents(target.id, options.signal)).tracks
      : (input.source ?? []);
    const songKey = (track: { name: string; artists: string[] }) =>
      trackIdentity({ artist: track.artists[0] ?? "", title: track.name });
    const presentUris = new Set(present.map((track) => track.uri));
    const presentSongs = new Set(present.map(songKey));
    const cache = await this.openCache();
    try {
      const identities = new Map(
        cache.identityTracks().map((track) => [track.uri, track]),
      );
      let tracks: PreviewTrack[] = [];
      const added: SortableTrack[] = [];
      const alreadyPresent: PlaylistPreview["already_present"] = [];
      const accept = (
        index: number,
        track: PreviewTrack,
        artistIds: (string | null)[],
      ) => {
        const { uri, name, artists } = track;
        const reason = presentUris.has(uri)
          ? "same_track"
          : presentSongs.has(songKey(track))
            ? "same_song_other_release"
            : null;
        if (reason) alreadyPresent.push({ index, uri, name, artists, reason });
        else {
          tracks.push(track);
          added.push({ ...track, artist_ids: artistIds, is_new: true });
        }
      };
      const invalid: PlaylistPreview["invalid"] = [];
      const duplicates: PlaylistPreview["duplicates"] = [];
      const seen = new Map<string, number>();
      for (const [index, original] of input.uris.entries()) {
        options.signal?.throwIfAborted();
        const uri = original.trim();
        const match = uriPattern.exec(uri);
        if (!match) {
          invalid.push({ index, uri: original, reason: "invalid_track_uri" });
          continue;
        }
        const previous = seen.get(uri);
        if (previous !== undefined) {
          duplicates.push({ index, uri, first_index: previous });
          continue;
        }
        seen.set(uri, index);
        const local = identities.get(uri);
        if (local)
          accept(
            index,
            {
              uri,
              name: local.name,
              artists: local.artists,
              source: local.liked ? "library" : "playlist",
            },
            local.artist_ids,
          );
        else {
          try {
            const parsed = trackSchema.safeParse(
              await this.client.request(`/tracks/${match[1]}`, {
                signal: options.signal,
              }),
            );
            if (
              !parsed.success ||
              parsed.data.uri !== uri ||
              parsed.data.is_local ||
              parsed.data.is_playable === false
            ) {
              invalid.push({
                index,
                uri,
                reason: "unavailable_or_unverified_track",
              });
              continue;
            }
            accept(
              index,
              {
                uri,
                name: parsed.data.name,
                artists: parsed.data.artists.map((artist) => artist.name),
                source: "catalog",
              },
              parsed.data.artists.map((artist) => artist.id ?? null),
            );
          } catch (error) {
            if (!(error instanceof SpotifyApiError && error.status === 404))
              throw error;
            invalid.push({ index, uri, reason: "track_not_found" });
          }
        }
        await options.onProgress?.(index + 1, input.uris.length);
      }
      if (input.arrange) {
        const originals = new Map(
          present.map((track): [string, SortableTrack] => [
            track.uri,
            {
              uri: track.uri,
              name: track.name,
              artists: track.artists,
              artist_ids: track.artist_ids,
              source: identities.get(track.uri)?.liked ? "library" : "playlist",
              is_new: false,
            },
          ]),
        );
        tracks = (
          await input.arrange([...originals.values(), ...added], cache)
        ).map(({ uri, name, artists, source }) => ({
          uri,
          name,
          artists,
          source,
        }));
      }
      const now = this.now();
      const preview: PlaylistPreview = {
        preview_id: randomUUID(),
        action: target ? "add" : "create",
        account_id: account,
        name: target?.name ?? input.name ?? "",
        description: target?.description ?? input.description ?? "",
        public: target ? target.public === true : (input.public ?? false),
        playlist_id: target?.id ?? null,
        playlist_url: target ? playlistUrl(target.id) : null,
        tracks,
        duplicates,
        already_present: alreadyPresent,
        invalid,
        created_at: now,
        expires_at: now + PREVIEW_TTL_MS,
        library_synced_at: cache.state()?.completedAt ?? null,
      };
      cache.playlistPreviews().save(preview);
      const {
        account_id: _account,
        created_at,
        expires_at,
        ...display
      } = preview;
      return {
        status: "preview" as const,
        ...display,
        created_at: new Date(created_at).toISOString(),
        expires_at: new Date(expires_at).toISOString(),
        track_count: tracks.length,
        requires_confirmation: true,
        warnings: cache.state()
          ? []
          : [
              "The library has not been synced; membership labels may be incomplete.",
            ],
        message:
          "No Spotify changes were made. Show this exact preview and wait for explicit user approval before calling commit_playlist. The token is single-use and expires in 30 minutes. Existing playlist items are preserved, and songs listed in already_present will not be added again.",
      };
    } finally {
      cache.close();
    }
  }

  /** Saves one preview per new playlist from songs that are already synced. */
  async previewSaved<T>(
    build: (cache: LibraryCache) => {
      playlists: { name: string; tracks: PreviewTrack[] }[];
      result: T;
    },
    signal?: AbortSignal,
  ) {
    const account = await this.account(signal);
    const cache = await this.openCache();
    try {
      const { playlists, result } = build(cache);
      const now = this.now();
      const expires = now + PREVIEW_TTL_MS;
      const store = cache.playlistPreviews();
      const previewIds = playlists.map(({ name, tracks }) => {
        const preview_id = randomUUID();
        store.save({
          preview_id,
          action: "create",
          account_id: account,
          name,
          description: "",
          public: false,
          playlist_id: null,
          playlist_url: null,
          tracks,
          duplicates: [],
          already_present: [],
          invalid: [],
          created_at: now,
          expires_at: expires,
          library_synced_at: cache.state()?.completedAt ?? null,
        });
        return preview_id;
      });
      return {
        result,
        previewIds,
        expires_at: new Date(expires).toISOString(),
      };
    } finally {
      cache.close();
    }
  }

  /** Pages through the exact songs a saved preview would write. */
  async previewTracks(id: string, limit: number, offset: number) {
    const cache = await this.openCache();
    try {
      const preview = cache.playlistPreviews().get(id)?.preview;
      if (!preview)
        throw new Error("Preview not found. Prepare a new preview.");
      const tracks = preview.tracks.slice(offset, offset + limit);
      const next = offset + tracks.length;
      return {
        name: preview.name,
        total: preview.tracks.length,
        offset,
        tracks,
        next_offset:
          tracks.length && next < preview.tracks.length ? next : null,
        expires_at: new Date(preview.expires_at).toISOString(),
      };
    } finally {
      cache.close();
    }
  }

  private previous(stored: StoredPreview, store: PreviewStore) {
    const result = stored.result;
    if (stored.state === "committing" && result && !processAlive(stored.pid)) {
      const uncertain: CommitResult = {
        ...result,
        status: "uncertain",
        uncertain_uris: [...result.not_attempted_uris],
        not_attempted_uris: [],
        message:
          "The committing process stopped. Remote state may differ from the last checkpoint. Check the playlist manually; this preview cannot be retried.",
      };
      store.progress(stored.preview.preview_id, uncertain, true);
      return { ...uncertain, replay: true };
    }
    return {
      ...result,
      status:
        result?.status === "committed"
          ? "already_committed"
          : (result?.status ?? "in_progress"),
      replay: true,
      message:
        result?.status === "committed"
          ? "This preview was already committed. No additional Spotify writes were made."
          : "This preview has already been claimed and cannot be retried. Check the existing result or playlist before preparing a new preview.",
    };
  }

  async commit(id: string, options: Options = {}) {
    const cache = await this.openCache();
    try {
      const store = cache.playlistPreviews();
      const stored = store.get(id);
      if (!stored)
        return {
          status: "unknown_preview",
          message:
            "Preview not found. Prepare a new preview and obtain approval.",
        };
      if (stored.state !== "pending") return this.previous(stored, store);
      const preview = stored.preview;
      if (preview.expires_at <= this.now())
        return {
          status: "expired",
          message:
            "This preview expired. Prepare a fresh preview and obtain approval before writing.",
        };
      if (!preview.tracks.length)
        return {
          status: "empty_preview",
          message:
            "There are no valid tracks to commit. No Spotify changes were made.",
        };
      const account = await this.account(options.signal);
      if (account !== preview.account_id)
        return {
          status: "account_mismatch",
          message:
            "Spotify account changed since the preview. Reconnect the original account or prepare a new preview and obtain approval.",
        };
      if (preview.playlist_id)
        await this.editable(preview.playlist_id, account, options.signal);
      const uris = preview.tracks.map((track) => track.uri);
      let result: CommitResult = {
        status: "in_progress",
        preview_id: id,
        playlist_id: preview.playlist_id,
        playlist_url: preview.playlist_url,
        added_count: 0,
        added_uris: [],
        failed_uris: [],
        uncertain_uris: [],
        not_attempted_uris: uris,
        message: "Commit in progress. Do not retry this preview.",
      };
      if (!store.claim(id, this.now(), result)) {
        const current = store.get(id);
        return current?.state !== "pending" && current
          ? this.previous(current, store)
          : {
              status: "expired",
              message:
                "The preview expired before it could be claimed. Prepare a fresh preview.",
            };
      }
      let phase: "create" | "add" =
        preview.action === "create" ? "create" : "add";
      let batch: string[] = [];
      let dispatched = false;
      try {
        if (preview.action === "create") {
          options.signal?.throwIfAborted();
          dispatched = true;
          const created = z.object({ id: z.string().regex(idPattern) }).parse(
            await this.client.request("/me/playlists", {
              method: "POST",
              body: {
                name: preview.name,
                description: preview.description,
                public: preview.public,
              },
              signal: options.signal,
            }),
          );
          result = {
            ...result,
            playlist_id: created.id,
            playlist_url: playlistUrl(created.id),
          };
          dispatched = false;
          store.progress(id, result);
        }
        phase = "add";
        for (let offset = 0; offset < uris.length; offset += 100) {
          batch = uris.slice(offset, offset + 100);
          options.signal?.throwIfAborted();
          dispatched = true;
          await this.client.request(`/playlists/${result.playlist_id}/items`, {
            method: "POST",
            body: { uris: batch },
            signal: options.signal,
          });
          dispatched = false;
          result = {
            ...result,
            added_count: offset + batch.length,
            added_uris: uris.slice(0, offset + batch.length),
            not_attempted_uris: uris.slice(offset + batch.length),
          };
          store.progress(id, result);
          await options
            .onProgress?.(result.added_count, uris.length)
            .catch(() => {});
        }
        result = {
          ...result,
          status: "committed",
          message:
            "The approved playlist changes were committed. This preview is now consumed.",
        };
      } catch (error) {
        const rejected =
          (error instanceof SpotifyApiError && error.status < 500) ||
          error instanceof LoginRequiredError ||
          error instanceof SpotifyConfigError;
        const uncertain = dispatched && !rejected;
        const remaining = uris.slice(result.added_count);
        result = {
          ...result,
          status: uncertain
            ? "uncertain"
            : result.added_count
              ? "partial_failure"
              : "failed",
          failed_uris: !uncertain && dispatched && phase === "add" ? batch : [],
          uncertain_uris: uncertain && phase === "add" ? batch : [],
          not_attempted_uris:
            dispatched && phase === "add"
              ? remaining.slice(batch.length)
              : remaining,
          message: `${safeError(error)} ${uncertain ? "The last write may have been applied." : "No further batches were sent."} This preview is consumed; do not retry it.`,
        };
      }
      store.progress(id, result, true);
      return result;
    } finally {
      cache.close();
    }
  }
}
