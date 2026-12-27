import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { DiscoveryService } from "../discovery/service.js";
import { runSpotifyTool } from "../spotify/session.js";
import { trackInputSchema } from "./catalog.js";
import { playlistId } from "./playlists.js";

export function registerDiscoveryTools(
  server: McpServer,
  discovery: DiscoveryService,
): void {
  server.registerTool(
    "discover_tracks",
    {
      description:
        "Find Liked Songs that fit tags and/or example tracks. Tags filter the library, and several tags must all match. Examples rank library artists by shared MusicBrainz tags and ListenBrainz listening similarity. A playlist_id the user owns fills the remaining example slots with its most frequent artists, reports them in seeds, and leaves out songs already in it. Returns library tracks only; when there are too few, it lists similar artists so you can suggest catalog songs and verify them with resolve_tracks. Matches describe the artist, not measured tempo or audio. Never changes playlists or accounts. Next: preview chosen URIs with create_playlist.",
      inputSchema: z
        .strictObject({
          tags: z.array(z.string().trim().min(1).max(200)).max(5).default([]),
          seeds: z.array(trackInputSchema).max(5).default([]),
          playlist_id: playlistId.optional(),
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
          signal: context.mcpReq.signal,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      }),
  );
}
