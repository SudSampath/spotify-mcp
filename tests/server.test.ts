import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { expect, it } from "vitest";

it("Given the built server without credentials, when a stdio client connects, then handshake, ping and playback tool listing succeed", async () => {
  const client = new Client({ name: "spotify-mcp-test", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: {},
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (data: Buffer) => {
    stderr += data.toString();
  });
  try {
    await client.connect(transport);
    expect(client.getServerVersion()).toMatchObject({
      name: "spotify-mcp",
      version: "0.1.0",
    });
    expect(client.getServerCapabilities()).toHaveProperty("tools");
    await expect(client.ping()).resolves.toEqual({});
    const instructions = client.getInstructions() ?? "";
    expect(instructions.split(/\s+/).length).toBeLessThan(300);
    const lead = instructions.slice(0, 512);
    const steps = [
      "get_library",
      "discover_tracks",
      "resolve_tracks",
      "create_playlist",
      "commit_playlist",
    ].map((name) => lead.indexOf(name));
    expect(steps).not.toContain(-1);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(lead).toContain("only after the user explicitly approves");
    expect(lead).toContain("Never dump the whole library");
    expect(lead).toContain("not measured tempo or BPM");
    const listing = await client.listTools();
    expect(listing.tools.map((tool) => tool.name).sort()).toEqual([
      "add_to_playlist",
      "commit_playlist",
      "create_playlist",
      "discover_tracks",
      "get_library",
      "get_playlist_tracks",
      "get_preview_tracks",
      "list_devices",
      "list_playlists",
      "next",
      "now_playing",
      "pause",
      "play",
      "previous",
      "resolve_tracks",
      "resume",
      "search",
      "sort_into_genres",
      "sort_playlist",
      "sync_library",
      "transfer_playback",
    ]);
    expect(
      listing.tools
        .filter((tool) => tool.annotations?.readOnlyHint)
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([
      "add_to_playlist",
      "create_playlist",
      "discover_tracks",
      "get_library",
      "get_playlist_tracks",
      "get_preview_tracks",
      "list_devices",
      "list_playlists",
      "now_playing",
      "resolve_tracks",
      "search",
      "sort_into_genres",
      "sort_playlist",
    ]);
    expect(stderr).toBe("");
  } finally {
    await client.close();
    await transport.close();
  }
});
