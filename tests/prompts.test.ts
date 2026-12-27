import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";

describe("build_playlist prompt", () => {
  const client = new Client({ name: "prompt-test", version: "0.1.0" });
  const server = createServer();

  beforeEach(async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
  });
  afterEach(async () => {
    await client.close();
    await server.close();
  });

  async function render(args: Record<string, string>): Promise<string> {
    const { messages } = await client.getPrompt({
      name: "build_playlist",
      arguments: args,
    });
    expect(messages).toHaveLength(1);
    const content = messages[0]?.content;
    if (content?.type !== "text") throw new Error("Expected a text message");
    return content.text;
  }

  it("Given a prompt listing, then build_playlist appears with its four arguments", async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual(["build_playlist"]);
    expect(
      prompts[0]?.arguments?.map(({ name, required }) => [name, !!required]),
    ).toEqual([
      ["description", true],
      ["example_tracks", false],
      ["length", false],
      ["source", false],
    ]);
  });

  it("Given sample arguments, then the message includes them and requires a preview and approval", async () => {
    const text = await render({
      description: "late-night jazz-funk",
      example_tracks: "Herbie Hancock – Chameleon; Vulfpeck – Dean Town",
      length: "40 tracks",
      source: "catalog-allowed",
    });
    expect(text).toContain("late-night jazz-funk");
    expect(text).toContain("Herbie Hancock – Chameleon; Vulfpeck – Dean Town");
    expect(text).toContain("40 tracks");
    expect(text).toContain("Mix songs from my Liked Songs and playlists");
    expect(text).toContain("Show me the full preview");
    expect(text).toContain(
      "Never call commit_playlist without my explicit approval",
    );
  });

  it("Given only a description, then it defaults to 25 tracks from Liked Songs first", async () => {
    const text = await render({ description: "ambient" });
    expect(text).toContain("Example tracks: none given");
    expect(text).toContain("25 tracks");
    expect(text).toContain("Use my Liked Songs and playlists first");
  });

  it("Given an unknown source, then the prompt is rejected", async () => {
    await expect(
      render({ description: "ambient", source: "anything" }),
    ).rejects.toThrow();
  });
});
