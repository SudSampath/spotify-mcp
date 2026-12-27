import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { LoginRequiredError } from "../auth/errors.js";
import type { LibraryCache, LibraryTrack } from "../library/cache.js";
import { LibraryService } from "../library/sync.js";
import { normalizeTag } from "../library/tags.js";
import type { PlaylistService } from "../playlist/service.js";
import type { SpotifyClient } from "../spotify/client.js";
import { runSpotifyTool } from "../spotify/session.js";

const textFilter = z.string().trim().min(1).max(200).optional();
export const librarySource = z
  .enum(["all", "liked", "playlists"])
  .default("all");
export const inPlaylists = z
  .array(z.string().regex(/^[A-Za-z0-9]{22}$/))
  .min(1)
  .max(50)
  .optional();
const addedAfter = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })])
  .transform((value) => new Date(value).toISOString())
  .optional();

export function short(value: string, length: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

export function libraryLine(
  track: LibraryTrack,
  genre?: string,
  tag?: string,
): string {
  const genres = genre
    ? [
        ...track.genres.filter((value) =>
          value.toLowerCase().includes(genre.toLowerCase()),
        ),
        ...track.genres.filter(
          (value) => !value.toLowerCase().includes(genre.toLowerCase()),
        ),
      ]
    : track.genres;
  const tags = tag
    ? track.tags.filter((value) => value.normalized.includes(normalizeTag(tag)))
    : track.tags;
  // Collaborators often share a tag, so list each label once.
  const labels = [
    ...new Set(
      tags.map(
        (value) =>
          `${value.source} ${value.level}${value.stale ? " (stale)" : ""}: ${short(value.name, 20)}`,
      ),
    ),
  ]
    .slice(0, 2)
    .join(", ");
  const places = track.playlists.length
    ? ` – in ${track.playlists
        .slice(0, 3)
        .map((name) => short(name, 30))
        .join(", ")}${track.liked ? "" : " (not liked)"}`
    : "";
  return `${short(track.artists.map((artist) => artist.name).join(", "), 32)} – ${short(track.title, 48)} – ${track.year ?? "?"} – ${short(genres.slice(0, 2).join(", "), 32) || "-"}${labels ? ` – ${labels}` : ""}${places} – ${track.uri}`;
}

export function registerLibraryTools(
  server: McpServer,
  client: SpotifyClient,
  openCache: (() => Promise<LibraryCache>) | undefined,
  playlists: PlaylistService,
): void {
  const library = new LibraryService(client, openCache);
  server.registerTool(
    "sync_library",
    {
      description:
        "Save Liked Songs and the songs in every playlist the user owns or collaborates on, so get_library and discover_tracks can search them. Reads Spotify without changing the account. Incremental by default: new likes and changed playlists only. full re-reads all Liked Songs and drops unliked ones. Playlists the user only follows cannot be read and are named in the result. Initial sync may take several minutes.",
      inputSchema: z.strictObject({ full: z.boolean().optional() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    (input, context) =>
      runSpotifyTool(async () => {
        const token = context.mcpReq._meta?.progressToken;
        let progress = 0;
        const notify = async (message: string) => {
          if (typeof token === "string" || typeof token === "number")
            await context.mcpReq.notify({
              method: "notifications/progress",
              params: { progressToken: token, progress: ++progress, message },
            });
        };
        const liked = await library.sync({
          full: input.full,
          signal: context.mcpReq.signal,
          onProgress: (counts) =>
            notify(
              `${counts.tracks} tracks and ${counts.artists} artists cached`,
            ),
        });
        // Liked Songs are already saved, so report a playlist problem beside them.
        const data = {
          ...liked,
          playlists: await playlists
            .sync({
              signal: context.mcpReq.signal,
              onProgress: (done, total) =>
                notify(`${done} of ${total} playlists read`),
            })
            .catch((error: unknown) => {
              context.mcpReq.signal.throwIfAborted();
              if (error instanceof LoginRequiredError) throw error;
              return {
                status: "failed" as const,
                message:
                  "Playlists could not be read. Previously saved playlist songs were kept. Run sync_library again.",
              };
            }),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }),
  );
  server.registerTool(
    "get_library",
    {
      description:
        "Search saved songs from Liked Songs and all of the user's own playlists. Each line names the playlists a song is in and marks songs that are not liked. Limit the search with source or in_playlists (IDs from list_playlists). Genre (Spotify only), artist, community tag, release year, and added_after filters combine with AND. Tags come from MusicBrainz and describe the artist, not the track. Results include Spotify URIs and mark stale tags. Coverage describes the whole library, including empty and missing lookups. No network request is made. Use filters and pages rather than reading the whole library. Next: pass chosen URIs to create_playlist, or use discover_tracks to find more.",
      inputSchema: z.strictObject({
        genre: textFilter,
        tag: textFilter,
        artist: textFilter,
        year: z.number().int().min(0).max(9999).optional(),
        added_after: addedAfter,
        source: librarySource,
        in_playlists: inPlaylists,
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().nonnegative().default(0),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    (input) =>
      runSpotifyTool(async (): Promise<CallToolResult> => {
        const data = await library.getLibrary(input);
        if (data.status === "needs_sync")
          return {
            content: [{ type: "text", text: data.message }],
            structuredContent: data,
          };
        const metadata = {
          total: data.total,
          limit: input.limit,
          offset: input.offset,
          returned: data.tracks.length,
          last_synced_at: data.last_synced_at,
          genre_coverage: data.genre_coverage,
          tag_coverage: data.tag_coverage,
          playlists: data.playlists,
          tag_sources: [
            { name: "MusicBrainz", url: "https://musicbrainz.org" },
          ],
        };
        const lines = data.tracks.map((track) =>
          libraryLine(track, input.genre, input.tag),
        );
        return {
          content: [
            {
              type: "text",
              text: `total=${metadata.total} limit=${input.limit} offset=${input.offset}${data.genre_coverage.spotify_genres_omitted ? " warning=Spotify genre data is missing; genre filtering has incomplete coverage." : ""}${data.playlists ? "" : " warning=Playlists are not saved yet, so only Liked Songs were searched. Run sync_library to include them."}\n${lines.join("\n")}`,
            },
          ],
          structuredContent: metadata,
        };
      }),
  );
}
