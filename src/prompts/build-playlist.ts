import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// MCP prompt arguments are always strings.
const argsSchema = z.object({
  description: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe("The vibe or genre, e.g. late-night jazz-funk"),
  example_tracks: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .describe("Example tracks as Artist – Title, separated by semicolons"),
  length: z
    .string()
    .trim()
    .max(50)
    .optional()
    .describe("How long it should be, e.g. 25 tracks (the default)"),
  source: z
    .enum(["library-first", "catalog-allowed"])
    .optional()
    .describe(
      "library-first (default) fills from Liked Songs and playlists, then the catalog; catalog-allowed mixes both freely",
    ),
});

type BuildPlaylistArgs = z.infer<typeof argsSchema>;

export function buildPlaylistMessage(args: BuildPlaylistArgs): string {
  const source =
    args.source === "catalog-allowed"
      ? "Mix songs from my Liked Songs and playlists with Spotify catalog tracks freely, whichever fit best."
      : "Use my Liked Songs and playlists first. Add catalog tracks only to fill the remaining places.";
  return `Build me a Spotify playlist.

- Vibe or genre: ${args.description}
- Example tracks: ${args.example_tracks || "none given"}
- Length: ${args.length || "25 tracks"}
- Source: ${source}

Steps:
1. Call get_library with limit 1 to check the cache and tag coverage. Tell me if coverage is low.
2. Find candidates with get_library tag filters or discover_tracks, using the example tracks as seeds. Never dump the whole library.
3. Verify your own catalog suggestions with resolve_tracks. Use only matched URIs.
4. Call create_playlist to prepare a private preview. Show me the full preview: every track in order, labeled library, playlist or catalog, plus anything removed or invalid.
5. Stop and ask for my approval. Never call commit_playlist without my explicit approval of that preview in this chat. This request is not approval. If I ask for changes, prepare and show a new preview.

Tags are community labels, mostly for the artist, so don't claim a measured tempo or BPM. If you can't find enough good fits, give me fewer tracks and say so.`;
}

export function registerBuildPlaylistPrompt(server: McpServer): void {
  server.registerPrompt(
    "build_playlist",
    {
      title: "Build a playlist",
      description:
        "Build a playlist from a vibe or genre and example tracks, with a preview to approve before anything is created.",
      argsSchema,
    },
    (args) => ({
      messages: [
        {
          role: "user",
          content: { type: "text", text: buildPlaylistMessage(args) },
        },
      ],
    }),
  );
}
