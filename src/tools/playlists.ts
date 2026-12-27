import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PlaylistService } from "../playlist/service.js";
import type { PlaylistSorter } from "../playlist/sort.js";
import { runSpotifyTool } from "../spotify/session.js";
import { short } from "./library.js";

const uris = z.array(z.string().max(2048)).min(1).max(500);
export const playlistId = z.string().regex(/^[A-Za-z0-9]{22}$/);
/** The most songs a preview prepared from chosen URIs can hold. */
const MAX_LISTED_URIS = 500;
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
};

/** Replaces URI lists too long for a chat reply with their counts. */
function withoutLongLists(result: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(result).map(([key, value]) =>
      Array.isArray(value) && value.length > MAX_LISTED_URIS
        ? [key.replace(/_uris$/, "_uri_count"), value.length]
        : [key, value],
    ),
  );
}

export function registerPlaylistTools(
  server: McpServer,
  playlists: PlaylistService,
  sorter: PlaylistSorter,
): void {
  server.registerTool(
    "list_playlists",
    {
      description:
        "List current Spotify user's playlists with ownership, track counts and URLs. Read-only; use limit/offset to page through results.",
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(50).default(20),
        offset: z.number().int().min(0).max(100_000).default(0),
      }),
      annotations: readOnly,
    },
    (input, context) =>
      runSpotifyTool(async () => {
        const data = await playlists.list(
          input.limit,
          input.offset,
          context.mcpReq.signal,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }),
  );
  server.registerTool(
    "get_playlist_tracks",
    {
      description:
        "Read songs in a playlist the user owns or collaborates on, in playlist order, one compact line each: artist – title – year – liked (only if in Liked Songs) – uri. Find the ID with list_playlists, and page with limit/offset until next_offset is null. Spotify does not allow reading other people's playlists.",
      inputSchema: z.strictObject({
        playlist_id: playlistId,
        limit: z.number().int().min(1).max(100).default(100),
        offset: z.number().int().min(0).max(100_000).default(0),
      }),
      annotations: readOnly,
    },
    (input, context) =>
      runSpotifyTool(async () => {
        const { tracks, ...page } = await playlists.tracks(
          input.playlist_id,
          input.limit,
          input.offset,
          context.mcpReq.signal,
        );
        const lines = tracks.map((track) =>
          [
            short(track.artists.join(", "), 40),
            short(track.name, 60),
            track.year ?? "?",
            ...(track.liked ? ["liked"] : []),
            track.uri,
          ].join(" – "),
        );
        return {
          content: [
            {
              type: "text",
              text: `${page.playlist.name}: total=${page.total} offset=${page.offset} returned=${tracks.length} skipped=${page.skipped} next_offset=${page.next_offset ?? "none"}\n${lines.join("\n")}`,
            },
          ],
          structuredContent: { ...page, returned: tracks.length },
        };
      }),
  );
  server.registerTool(
    "create_playlist",
    {
      description:
        "PREVIEW ONLY: validate up to 500 track URIs, remove and list duplicates, flag invalid/unavailable tracks, and show library/catalog membership in order. Creates a local preview token expiring in 30 minutes; makes no Spotify changes. Show the full preview and obtain explicit user approval before commit_playlist. Defaults to a private playlist.",
      inputSchema: z.strictObject({
        name: z.string().trim().min(1).max(100),
        description: z.string().max(300).default(""),
        public: z.boolean().default(false),
        uris,
      }),
      annotations: readOnly,
    },
    (input, context) =>
      runSpotifyTool(async () => {
        const data = await playlists.preview(input, {
          signal: context.mcpReq.signal,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }),
  );
  server.registerTool(
    "add_to_playlist",
    {
      description:
        "PREVIEW ONLY: prepare additions to an owned or collaborative playlist. Does not write to Spotify. Validates the target and tracks and preserves input order. Songs already in the playlist, including other releases of the same song, are listed in already_present and left out. Show the preview and obtain explicit user approval before commit_playlist performs the write.",
      inputSchema: z.strictObject({ playlist_id: playlistId, uris }),
      annotations: readOnly,
    },
    (input, context) =>
      runSpotifyTool(async () => {
        const data = await playlists.preview(input, {
          signal: context.mcpReq.signal,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }),
  );
  server.registerTool(
    "sort_playlist",
    {
      description:
        "PREVIEW ONLY: prepare a new private playlist holding every song of an existing one, grouped by broad genre, plus any new songs you pass in uris. The original never changes. Choose new songs first: discover_tracks with this playlist_id and source liked, then catalog songs from resolve_tracks; ones already in the playlist, including other releases of the same song, are left out. New songs are marked NEW at the end of their genre. Genres come from artists' community tags, not measured audio, and songs without one are kept in a last group. Handles up to 1,000 songs. Show the full preview and obtain explicit user approval before commit_playlist.",
      inputSchema: z.strictObject({
        playlist_id: playlistId,
        name: z.string().trim().min(1).max(100).optional(),
        uris: z.array(z.string().max(2048)).max(100).default([]),
      }),
      annotations: readOnly,
    },
    (input, context) =>
      runSpotifyTool(async () => {
        const { groups, preview } = await sorter.sort(
          input,
          context.mcpReq.signal,
        );
        const text = groups.map((group) =>
          [
            `\n${group.genre ?? "No genre found"} (${group.tracks.length})`,
            ...group.tracks.map(
              (track) =>
                `${track.is_new ? `NEW (${track.source}) ` : ""}${short(track.artists.join(", "), 40)} – ${short(track.name, 60)}`,
            ),
          ].join("\n"),
        );
        return {
          content: [
            {
              type: "text",
              text: `${JSON.stringify(preview)}\n${text.join("\n")}`,
            },
          ],
          structuredContent: preview,
        };
      }),
  );
  server.registerTool(
    "sort_into_genres",
    {
      description:
        "PLAN ONLY: sort saved songs from Liked Songs and any or all playlists into about a dozen broad genres, one new playlist each. Every song lands in exactly one genre or in unsorted, and songs saved more than once are merged. By default uses Liked Songs and all readable playlists; set liked to false or pass playlist IDs from list_playlists to narrow it. Returns each genre's size, sample songs and preview_id, and makes no Spotify changes. Uses songs from the last sync_library, so sync first if it's old. Genres come from artists' community tags, not measured audio. Show the plan, then call commit_playlist only for the genres the user explicitly approves. Running it again plans new playlists; it never updates earlier ones.",
      inputSchema: z
        .strictObject({
          liked: z.boolean().default(true),
          playlists: z
            .union([
              z.enum(["all", "none"]),
              z.array(playlistId).min(1).max(50),
            ])
            .default("all"),
        })
        .refine((input) => input.liked || input.playlists !== "none", {
          message: "Choose Liked Songs, playlists or both.",
        }),
      annotations: readOnly,
    },
    (input, context) =>
      runSpotifyTool(async () => {
        const data = await sorter.plan(input, context.mcpReq.signal);
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }),
  );
  server.registerTool(
    "get_preview_tracks",
    {
      description:
        "List the exact songs a preview_id would write, in order, one line each: artist – title – library, playlist or catalog. Use it when the user wants to see a genre from sort_into_genres before approving it. Page with limit/offset until next_offset is null. Makes no changes.",
      inputSchema: z.strictObject({
        preview_id: z.uuid(),
        limit: z.number().int().min(1).max(200).default(100),
        offset: z.number().int().min(0).max(100_000).default(0),
      }),
      annotations: { ...readOnly, openWorldHint: false },
    },
    (input) =>
      runSpotifyTool(async () => {
        const { tracks, ...page } = await playlists.previewTracks(
          input.preview_id,
          input.limit,
          input.offset,
        );
        const lines = tracks.map(
          (track) =>
            `${short(track.artists.join(", "), 40)} – ${short(track.name, 60)} – ${track.source}`,
        );
        return {
          content: [
            {
              type: "text",
              text: `${page.name}: total=${page.total} offset=${page.offset} returned=${tracks.length} next_offset=${page.next_offset ?? "none"}\n${lines.join("\n")}`,
            },
          ],
          structuredContent: { ...page, returned: tracks.length },
        };
      }),
  );
  server.registerTool(
    "commit_playlist",
    {
      description:
        "WRITES TO SPOTIFY. Call only after the user explicitly approves this exact preview. Consumes a single-use preview_id to create the approved playlist or append approved tracks in batches of 100. Repeated calls never repeat writes. Partial/uncertain failures report progress and must be reviewed manually; never automatically retry them or prepare a replacement preview.",
      inputSchema: z.strictObject({ preview_id: z.uuid() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (input, context) =>
      runSpotifyTool(async () => {
        const token = context.mcpReq._meta?.progressToken;
        const result = await playlists.commit(input.preview_id, {
          signal: context.mcpReq.signal,
          onProgress: async (added, total) => {
            if (typeof token === "string" || typeof token === "number")
              await context.mcpReq.notify({
                method: "notifications/progress",
                params: {
                  progressToken: token,
                  progress: added,
                  total,
                  message: `${added} of ${total} approved tracks added`,
                },
              });
          },
        });
        const data = withoutLongLists(result);
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }),
  );
}
