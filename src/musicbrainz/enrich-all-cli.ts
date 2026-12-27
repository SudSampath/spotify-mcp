import { parseArgs } from "node:util";
import { CONFIG_DIRECTORY } from "../auth/config.js";
import { LibraryCache } from "../library/cache.js";
import { MusicBrainzClient, MusicBrainzError } from "./client.js";
import { tagLibraryArtists } from "./enrichment.js";

const USAGE =
  "Usage: pnpm enrich:all [--status] [--data-dir PATH]\nTags every artist in your saved Liked Songs and playlists from MusicBrainz, at most one request per second. Finished batches are saved; rerun to resume. Ctrl-C stops safely. --status reads local coverage without network access.\nRequests identify this project by its repository URL; set MUSICBRAINZ_CONTACT to use another URL or email.";
const print = (value: unknown) => console.log(JSON.stringify(value));

async function main(): Promise<void> {
  let values: { "data-dir"?: string; status?: boolean; help?: boolean };
  try {
    values = parseArgs({
      options: {
        "data-dir": { type: "string" },
        status: { type: "boolean" },
        help: { type: "boolean" },
      },
      strict: true,
    }).values;
  } catch {
    throw new Error("Invalid arguments. Run pnpm enrich:all --help.");
  }
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const directory = values["data-dir"] ?? CONFIG_DIRECTORY;
  const openCache = () => LibraryCache.open(directory);
  if (values.status) {
    const cache = await openCache();
    try {
      print({
        event: "coverage",
        coverage: cache.tagCoverage(),
        library_synced_at: cache.state()?.completedAt ?? null,
      });
    } finally {
      cache.close();
    }
    return;
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  print({ event: "starting", source: "MusicBrainz", pid: process.pid });
  try {
    const result = await tagLibraryArtists({
      client: new MusicBrainzClient({
        contact: process.env.MUSICBRAINZ_CONTACT,
      }),
      openCache,
      signal: abort.signal,
      onProgress: (progress) => print({ event: "progress", ...progress }),
    });
    print({ event: "finished", ...result });
    if (result.status !== "complete") process.exitCode = 1;
  } catch (error) {
    if (!abort.signal.aborted) throw error;
    print({
      event: "interrupted",
      message: "Stopped safely. Finished batches are saved; rerun to resume.",
    });
    process.exitCode = 130;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

await main().catch((error: unknown) => {
  const known =
    error instanceof MusicBrainzError ||
    (error instanceof Error &&
      /^(Invalid arguments|A library sync)/.test(error.message));
  console.error(
    JSON.stringify({
      event: "error",
      message:
        known && error instanceof Error
          ? error.message
          : "Tagging stopped. Finished batches are saved; rerun to resume.",
    }),
  );
  process.exitCode = 1;
});
