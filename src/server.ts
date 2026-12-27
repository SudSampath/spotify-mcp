import { McpServer } from "@modelcontextprotocol/server";
import { DiscoveryService } from "./discovery/service.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import type { LibraryCache } from "./library/cache.js";
import { PlaylistService } from "./playlist/service.js";
import { PlaylistSorter } from "./playlist/sort.js";
import { registerBuildPlaylistPrompt } from "./prompts/build-playlist.js";
import { CatalogService } from "./spotify/catalog.js";
import type { SpotifyClient } from "./spotify/client.js";
import { createSpotifyClient } from "./spotify/session.js";
import { registerCatalogTools } from "./tools/catalog.js";
import { registerDiscoveryTools } from "./tools/discovery.js";
import { registerLibraryTools } from "./tools/library.js";
import { registerPlaybackTools } from "./tools/playback.js";
import { registerPlaylistTools } from "./tools/playlists.js";

export function createServer(
  client: SpotifyClient = createSpotifyClient(),
  openLibraryCache?: () => Promise<LibraryCache>,
  playlists = new PlaylistService(client, openLibraryCache),
  discovery = new DiscoveryService(new CatalogService(client), {
    openCache: openLibraryCache,
    playlists,
  }),
  sorter = new PlaylistSorter(playlists),
): McpServer {
  const server = new McpServer(
    { name: "spotify-mcp", version: "0.1.0" },
    {
      capabilities: { tools: {}, prompts: {} },
      instructions: SERVER_INSTRUCTIONS,
    },
  );
  registerPlaybackTools(server, client);
  registerPlaylistTools(server, playlists, sorter);
  registerCatalogTools(server, client);
  registerLibraryTools(server, client, openLibraryCache, playlists);
  registerDiscoveryTools(server, discovery);
  registerBuildPlaylistPrompt(server);
  return server;
}
