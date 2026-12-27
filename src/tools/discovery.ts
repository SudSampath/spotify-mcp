import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { DiscoveryService } from "../discovery/service.js";
import { runSpotifyTool } from "../spotify/session.js";
import { trackInputSchema } from "./catalog.js";
import { inPlaylists, librarySource } from "./library.js";
import { playlistId } from "./playlists.js";

export function registerDiscoveryTools(
  server: McpServer,
  discovery: DiscoveryService,
): void {
  server.registerTool(
    "discover_tracks",
    {
      description:
        "Find songs in Liked Songs and the user's own playlists that fit tags and/or examples. Limit where it looks with source or in_playlists (IDs from list_playlists). Tags filter songs, and several tags must all match. An example needs an artist; the title is optional. Examples rank library artists by shared MusicBrainz tags and ListenBrainz listening similarity. A playlist_id the user owns fills the remaining example slots with its most frequent artists, reports them in seeds, and leaves out songs already in it. Returns saved songs only, each with its playlists and whether it is liked; when there are too few, it lists similar artists so you can suggest catalog songs and verify them with resolve_tracks. Matches describe the artist, not measured tempo or audio. Never changes playlists or accounts. Next: preview chosen URIs with create_playlist.",
      inputSchema: z
        .strictObject({
          tags: z.array(z.string().trim().min(1).max(200)).max(5).default([]),
          seeds: z
            .array(
              trackInputSchema.extend({
                title: trackInputSchema.shape.title.optional(),
              }),
            )
            .max(5)
            .default([]),
          playlist_id: playlistId.optional(),
          source: librarySource,
          in_playlists: inPlaylists,
          limit: z.number().int().min(1).max(50).default(20),
        })
        .refine(
          (input) =>
            input.tags.length + input.seeds.length > 0 ||
            input.playlist_id !== undefined,
          { message: "Provide at least one tag, seed track or playlist." },
        ),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    (input, context) =>
      runSpotifyTool(async () => {
        const data = await discovery.discover({
          ...input,
          seeds: input.seeds.map(({ artist, title = "" }) => ({
            artist,
            title,
          })),
          signal: context.mcpReq.signal,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }),
  );
}
