# Spotify MCP

Personal Spotify MCP server for Claude Code and Codex, running locally over stdio.
The server has nineteen tools for playback, catalog search and resolution, a local
Liked Songs cache, and optional Last.fm enrichment and discovery. It uses the
Spotify Web API with PKCE login and automatic token refresh. It starts without
credentials; Spotify requests return login instructions until you connect your
account. Playlist changes require an explicit preview and approval.

## Develop

Use Node **22.13 or newer** and **pnpm 10.33.0**. The local cache uses Node's built-in
SQLite, available without an experimental command-line flag from Node 22.13.
Node 22 may emit a SQLite experimental warning on stderr when the cache first opens.

```sh
pnpm install --frozen-lockfile
pnpm check
```

`check` runs lint/format validation, TypeScript checking, a production build, and
tests. `pnpm test` builds before testing so the stdio integration test always runs
the current code. HTTP fixtures and credentials in tests are synthetic; no Spotify
account or network access is needed to run the tests.

```sh
pnpm format     # Apply formatting and safe lint fixes
pnpm build     # Compile src/ to dist/
node dist/index.js
```

The server waits for MCP messages on stdin. Use `node` with the absolute path to
`dist/index.js` when configuring an MCP host. stdout carries only MCP messages;
diagnostics belong on stderr.

## Verify with MCP Inspector

After building:

```sh
pnpm dlx @modelcontextprotocol/inspector@2.13.0 --cli node dist/index.js --method tools/list
```

Expected result: nineteen playback, catalog, library, and Last.fm tools listed below. The pinned Inspector
command requires Node 22.19 or newer. To inspect interactively, omit `--cli` and
`--method tools/list`.

The automated stdio test also verifies the handshake, server identity, tool
capability, ping, and tool listing with no inherited credentials.

## Playback tools

| Tool                               | Behavior                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `now_playing`                      | Read the current track, artists, album, position, duration, device, and URI.                                               |
| `list_devices`                     | Read available devices, their IDs, active state, and restrictions.                                                         |
| `play({uri?, query?, device_id?})` | Start a track, album, or playlist URI, or search and play the best matching track. Supply exactly one of `uri` or `query`. |
| `pause({device_id?})`              | Pause playback.                                                                                                            |
| `resume({device_id?})`             | Resume the existing playback context.                                                                                      |
| `next({device_id?})`               | Skip to the next track.                                                                                                    |
| `previous({device_id?})`           | Return to the previous track.                                                                                              |
| `transfer_playback({device_id})`   | Move playback to a device while preserving the playing/paused state.                                                       |

For example, call `play` with `{ "query": "track title artist name" }`. Search
requests five Spotify results and selects the first playable match. Track URIs use
Spotify's `uris` playback field; album and playlist URIs use `context_uri`.

Without `device_id`, controls use an active, unrestricted device. If none exists,
the tool returns `needs_device`, the available devices, and instructions to choose
one. It does not select an inactive device automatically. If no devices are
available, open Spotify on the device you want to use and retry. Explicitly
selected unavailable or restricted devices also return selection instructions.

`now_playing` and `list_devices` are marked read-only; the other tools change
playback and are annotated accordingly. No playback returns a successful idle
response. Spotify errors retain the HTTP status and provider message, including
Premium or permission errors. Playback control requires Spotify Premium.

To verify live reads after login:

```sh
pnpm dlx @modelcontextprotocol/inspector@2.13.0 --cli node dist/index.js --method tools/call --tool-name list_devices
pnpm dlx @modelcontextprotocol/inspector@2.13.0 --cli node dist/index.js --method tools/call --tool-name now_playing
```

## Catalog search and identity resolution

| Tool                                               | Behavior                                                                                                                                                         |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search({query, type?, limit?})`                   | Search Spotify tracks, artists, albums, playlists, shows, episodes, or audiobooks. Defaults to tracks and five results; limits above ten are capped at ten.      |
| `resolve_tracks({tracks: [{artist, title}, ...]})` | Verify up to fifty suggestions. Returns `matched` and `unresolved` groups retaining input order and original indexes. Only matched entries include Spotify URIs. |

Track searches return names, artists, albums, years, and URIs. Resolution tries
`track:"title" artist:"artist"` first, then a plain query if filters are rejected
or no acceptable identity is found. Normalized identity matching tolerates case,
accents, punctuation, guest credits, and remaster labels. Different titles,
artists, or uncertain versions stay unresolved. Fuzzy scores rank the closest
candidate but cannot authorize a match. Studio recordings are preferred unless a
live/remix version was requested. Explicitly unavailable or local-only recordings
are not accepted. A verified URI establishes identity; playback still depends on
Spotify availability and account access.

For example, `resolve_tracks` accepts:

```json
{ "tracks": [{ "artist": "Herbie Hancock", "title": "Chameleon" }] }
```

Both tools are read-only, honor Spotify rate limits, and support cancellation.
Batch resolution sends progress notifications when the MCP client requests them.

## Playlist previews and commits

| Tool                                                   | Behavior                                                                                                                                        |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_playlists({limit?, offset?})`                    | Read playlist IDs, names, track counts, ownership, visibility, and URLs. Defaults to 20 results, maximum 50, with `next_offset` for pagination. |
| `create_playlist({name, description?, uris, public?})` | Prepare a local preview for a new playlist. Defaults to private; no Spotify changes.                                                            |
| `add_to_playlist({playlist_id, uris})`                 | Prepare a local preview of additions to an existing owned or collaborative playlist. No Spotify changes.                                        |
| `commit_playlist({preview_id})`                        | Write the exact approved preview: create a playlist if needed, then append tracks in batches of at most 100.                                    |

First use library filtering/discovery and `resolve_tracks` to choose real tracks.
Both preview tools accept at most 500 track URIs. They preserve input order, list
removed duplicates and invalid/unavailable URIs, and tag tracks as `library` or
`catalog`. Cached identities are reused; catalog URIs are verified with Spotify.
Only valid, verified tracks enter the preview. An empty preview cannot be committed.
Previews list titles/artists, name, description, visibility, and track count.

**Show the full preview and wait for explicit approval in chat before calling
`commit_playlist`.** Preparing a preview never authorizes committing it. Playlist
addition previews preserve existing items and deduplicate only within the request.

Preview tokens expire after 30 minutes and are bound to the Spotify account that
prepared them. They persist privately in the local SQLite cache. Committing checks
the account and target access again, then atomically claims the token before any
Spotify write. Multiple processes and server restarts share the same token state.
A successful repeat returns `already_committed` and the existing URL without writes.
Owned playlists are editable; collaborative targets must also appear in the current
user's playlists, and Spotify remains authoritative about final write permission.

The response separates confirmed additions, rejected URIs, uncertain URIs, and
unattempted URIs. Network loss, malformed success responses, or server errors may
mean a write happened without confirmation. Such previews are consumed and cannot
be retried. Review the existing playlist manually before preparing a replacement
preview; never automatically repeat a possibly successful write. Interrupted
processes likewise retain their claim and report uncertainty. Rate-limit rejections
still use the HTTP client's bounded retries and `Retry-After` handling.

`list_playlists`, `create_playlist`, and `add_to_playlist` are annotated read-only
with respect to Spotify. Only `commit_playlist` changes playlists. No deletion,
removal, or reordering tools are provided. Test coverage includes the complete
sync → resolve → preview → commit flow using synthetic data and mocked HTTP.

## Agent guidance

The server sends short instructions when a client connects: check the library cache
and tag coverage, filter by tag or run `discover_tracks`, verify suggestions with
`resolve_tracks`, preview with `create_playlist`, and call `commit_playlist` only
after explicit approval. They also say that Last.fm tags are not measured BPM and
that the library should be filtered and paged, never read whole.

The `build_playlist` prompt starts the same flow from arguments:

| Argument         | Meaning                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| `description`    | Required. The vibe or genre.                                                                                       |
| `example_tracks` | Optional. `Artist – Title` entries separated by semicolons.                                                        |
| `length`         | Optional. Defaults to 25 tracks.                                                                                   |
| `source`         | Optional. `library-first` (default) fills from Liked Songs, then the catalog. `catalog-allowed` mixes both freely. |

Claude Code lists MCP prompts as slash commands. Codex reads server instructions but
does not surface MCP prompts (checked 2026-12-26,
[openai/codex#5059](https://github.com/openai/codex/issues/5059)), so the
instructions describe the whole flow on their own, with the essentials in the first
512 characters.

## Liked Songs cache

| Tool                                                                                     | Behavior                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync_library({full?})`                                                                  | Read Liked Songs and cache metadata locally. Incremental by default after the initial complete sync; `full: true` reconciles the entire cache and removes unliked tracks. |
| `get_library({genre?, artist?, tag?, tag_level?, year?, added_after?, limit?, offset?})` | Read compact track lines from the local cache without calling Spotify.                                                                                                    |

The database is `~/.config/spotify-mcp/library.sqlite`, with mode `0600` inside the
private config directory. Tracks retain URI, title, artists, album, release year,
and date added. Artist metadata is cached and reused. No library operation likes,
unlikes, or otherwise changes anything in Spotify.

Incremental sync reads newest-added pages until it passes the previous completed
sync's timestamp, including all tracks tied at that timestamp. Failed syncs retain
completed pages and artist lookups without advancing that checkpoint. A retry
upserts existing rows. Full-sync removals happen only after every page succeeds.
Concurrent syncs are rejected; cache queries remain available during a sync.

`get_library` combines supplied filters with AND. Genre and artist filters are
literal substrings; `year` is the album release year. `added_after` accepts an ISO
date or timestamp and excludes tracks added exactly at the boundary. Results are
ordered by date added descending, then URI, with default `limit=50`, maximum 100,
and default `offset=0`. The response includes a matching total and one line per
track: `artist – title – year – genres – uri`. Long display fields are clipped;
the URI is retained in full and the stored metadata is unchanged. Before the first
completed sync, the tool asks you to run `sync_library`.

Initial sync can take several minutes for a large library, especially when
artist-genre lookups are available. It honors Spotify rate limits and sends MCP
progress notifications when the client requests them. Allow a sufficiently long
tool timeout in your MCP host. Null/unavailable and local-only tracks without
usable Spotify metadata are skipped and counted.

### Genre coverage

Spotify's artist `genres` field is deprecated and may be absent for an app. After
three responses omit the field, if no response has included a genres array, sync
stops further artist lookups and caches the remaining identities without genre
labels. An explicit empty array does not trigger this behavior. The omission
decision is retained in the local cache so incremental sync does not repeat those
unproductive requests.

Sync and query results report genre coverage and warn when the field was omitted.
Genre filtering uses only actual cached labels; missing metadata is never guessed.
Artist genres are hints about a track, rather than track-level classifications.
Last.fm tags are stored separately and can be queried with the `tag` filter below.

## Last.fm enrichment

Community tag metadata is provided by [Last.fm](https://www.last.fm), with catalogue
and tag links included in lookup results. Tags are qualitative evidence: they do
not provide measured BPM, beat grids, or audio-derived energy. Artist tags describe
an artist's styles and do not establish that every track has those qualities.

Set up a key locally:

1. Create an application at [Last.fm API accounts](https://www.last.fm/api/account/create).
   These public read methods do not need a callback URL or Last.fm user-session login.
2. From this project, run `pnpm lastfm:configure` in an interactive terminal. Paste
   the API key at the hidden-input prompt. The shared secret is not used.
3. The key is saved to `~/.config/spotify-mcp/lastfm.json` with mode `0600` in the
   private config directory. `LASTFM_API_KEY` can override the file. Keep actual
   values outside the repository, chat, and command-line arguments.

| Tool                                                                                 | Behavior                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_track_tags({uri?, artist?, title?, include_artist_fallback?, request_budget?})` | Look up one cached Spotify URI, or an artist/title pair. Returns track tags with source, raw labels, normalized labels, counts when supplied, source URLs, and timestamps. Artist fallback is opt-in and returned separately. |
| `enrich_library({scope?, limit?, offset?, request_budget?})`                         | Enrich a bounded slice of cached Liked Songs with artist- or track-level tags. Defaults to artist scope, 20 selected tracks, offset 0, and at most 20 HTTP requests.                                                          |

For example, call `enrich_library` with `{ "scope": "artist", "limit": 20,
"request_budget": 20 }`, then query `get_library` with `{ "tag": "jazz",
"tag_level": "artist" }`. For tempo or rhythmic hints, enrich track scope and use
`tag_level: "track"`. Results retain their source and evidence level; an artist's
tag is never silently converted into a track tag or a Spotify genre.

`get_library` accepts `tag` and `tag_level` (`any`, `track`, or `artist`) alongside
its existing filters. It reports track-level and artist-level coverage for the whole library, including
recorded/empty/unprocessed lookups and fresh/stale tag counts. Provider-permitted
stale labels continue to match after expiry and are marked `(stale)`; missing or
provider-restricted expired metadata do not match. The existing `genre` filter continues to use
Spotify artist genres only. Compact lines label Last.fm evidence; `get_track_tags`
provides the complete source links and metadata for a selected URI.

Batch work is explicit and bounded: `limit` is at most 50 tracks and
`request_budget` is at most 50 HTTP attempts, including retries. `get_track_tags`
has a separate default budget of 3, maximum 5. Multi-artist tracks and retries can
exhaust a batch budget before all selected tracks finish. Resume with the returned
`next_offset`, which points to the first incomplete track. Shared artist lookups
are reused across that artist's cached tracks. The tools never silently scan the
entire library, scrobble, change Last.fm data, or write to Spotify.

Tag lookups refresh after 30 days, or 7 days when empty/not found.
Shorter provider cache lifetimes are honored; `no-store`/`no-cache` responses are
not persisted. Failures are not cached as empty results. Requests are serialized
and gently paced, with bounded retries for transient HTTP/API failures and support
for `Retry-After`, including Last.fm error payloads returned with HTTP 200. API keys
and credential-bearing URLs are excluded from surfaced errors and stored source
links. Missing keys or outages leave Spotify tools and cached-library reads usable.

## Whole-library tagging

Run this finite job in a terminal outside chat:

```sh
pnpm enrich:all
pnpm enrich:all --status
```

The job tags every distinct library artist first, then every cached track using
its primary artist/title. It requires a completed `sync_library` and the locally
configured Last.fm key. Progress is printed as JSON lines containing counts, not
track names or API keys. `--status` reads local coverage without credentials or
HTTP. Artist and track lookup coverage includes confirmed empty results; tag
coverage counts only actual labels. Both describe the whole library.

Every successful or confirmed empty lookup is saved immediately. Ctrl-C/SIGTERM
stops safely; rerun the same command to resume. Fresh completed lookups cost zero
HTTP requests, and a rerun after syncing new songs only fetches new/due identities.
The CLI runs at most two requests per second, with the existing serialized client,
HTTP/API error handling and bounded rate-limit retries. Persistent provider errors
stop the job with its checkpoints intact. Sync/enrichment writers are serialized
while a job runs; cached reads remain available. There is no recurring service or
automatic whole-library pass during an MCP tool call.

Optional controls:

```sh
pnpm enrich:all --scope artist
pnpm enrich:all --scope track
pnpm enrich:all --max-requests 20
```

The request budget counts actual HTTP attempts, including retries. A bounded run
reports `budget_exhausted`; a completed warm run reports zero requests. An
`incomplete` result means provider restrictions prevented retaining some lookups.
`--data-dir PATH` selects an alternate private config/cache directory.

Our tag refresh defaults are 30 days for positive data and 7 days for empty data.
Shorter provider lifetimes override these defaults; no-store/no-cache responses
are not retained and remove any older snapshot for that identity. Stale labels
remain searchable only when the saved provider policy allows it. Legacy entries
without recorded policy are refreshed before stale reuse is enabled. Refreshing
an empty result removes previous positive matches. Discovery candidate lists keep
their separate 24-hour/6-hour expiry and are never served stale.

The [Last.fm API terms](https://www.last.fm/api/tos), checked on 2026-11-19,
require respecting response cache headers and limit retained Last.fm data to
100 MB. The implementation uses a conservative 90 MB payload budget across tag
and discovery caches, rejects writes beyond it, and reports stored bytes. The
terms do not specify a fixed numeric request rate; the CLI's pacing is a local
conservative choice, and provider rate-limit responses remain authoritative.

## Last.fm discovery

`discover_tracks({tags?, seeds?, limit?, tag_level?, request_budget?, resolve_limit?})`
finds suggestions from community tags and/or example tracks. Supply one to five
tags or artist/title seeds (up to five of each). The result limit defaults to 20,
maximum 50. For example:

```json
{"tags":["uptempo"],"tag_level":"track","limit":10}
{"seeds":[{"artist":"Herbie Hancock","title":"Chameleon"}],"limit":10}
```

Matching cached Liked Songs come first. Last.fm tag charts and similar-track lists
fill remaining places; new catalog identities pass through the Spotify resolver.
Candidates and final Spotify URIs are deduplicated. Each result identifies library
or catalog membership, identity verification, supporting labels or raw similarity
scores, source links, and retrieval/expiry times. Unresolved candidates are returned
separately without actionable Spotify URIs.

Multiple tags require evidence for every tag. Seed similarity alone cannot prove
a requested tag. `tag_level` controls cached evidence (`any` by default, or
`track`/`artist`); tag-chart associations are track evidence. Unknown labels do not match. Permitted stale library labels remain usable with
explicit stale evidence; expired provider-restricted labels do not match. Similarity and tags describe community associations, not
measured BPM or beats. Sparse coverage can yield fewer results than requested;
responses include coverage, request counts, and warnings.

Discovery defaults to ten Last.fm HTTP attempts (maximum twenty, retries included)
and twenty catalog candidate verifications (maximum fifty). Each source reads at
most fifty candidates. Verification uses at most two search queries per candidate,
with the Spotify client's bounded rate-limit retries. Library identities are
checked locally before spending catalog requests. There is no automatic
whole-library enrichment pass.

Source lists are cached for 24 hours, or 6 hours when empty/not found. Shorter
provider expiry and no-store rules apply. Repeating a source lookup avoids Last.fm
HTTP; catalog identities are verified again. Missing keys or provider failures
retain supported local matches with a warning. Spotify-only tools remain usable.
Discovery returns suggestions and never changes playlists, playback, or accounts.

## Connect your Spotify account

1. Create a personal app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard)
   with Web API enabled and redirect URI **`http://127.0.0.1:8888/callback`**.
2. Save its client ID to `~/.config/spotify-mcp/config.json`:

   ```json
   { "clientId": "your-client-id" }
   ```

   Alternatively, set `SPOTIFY_CLIENT_ID` in your local environment. Keep the actual
   value outside the repository and chat. No client secret is used.
3. Run `chmod 600 ~/.config/spotify-mcp/config.json` if using the file.
4. From this project, run `pnpm auth` and approve Spotify's permission screen.
   The command opens your default Mac browser, listens on loopback for up to two
   minutes, validates the callback state, and prints the connected account.

Tokens are saved atomically to `~/.config/spotify-mcp/tokens.json` with mode `0600`;
the directory is restricted to `0700`. Access tokens refresh 30 seconds before
expiry. A Spotify 401 triggers one refresh and one retry. Rotated refresh tokens
replace the old value; a refresh response without one preserves the existing
refresh token. Revoked credentials ask you to run `pnpm auth` again.

`createSpotifyClient()` in `src/spotify/session.ts` connects the HTTP client to
this token lifecycle. Spotify tools use `runSpotifyTool()` so missing
or revoked credentials produce readable MCP errors and leave the server running.
The server reads tokens lazily, so a successful login also fixes an already-running
server's next Spotify call.

The tests cover the full browser-callback flow over loopback with mocked Spotify
responses, including rejected state, denied approval, timeout, private file modes,
token refresh/rotation, concurrent refreshes in one process, and bounded 401
recovery. No real credentials are test fixtures.

## Spotify HTTP client

`src/spotify/client.ts` exports `SpotifyClient` and `SpotifyApiError`:

- Inject `getAccessToken`, a synchronous or asynchronous function returning an
  access token, and optionally `refreshAccessToken` for one-time 401 recovery.
  `createSpotifyClient()` supplies both from the local OAuth token manager.
- `request<T>("/me/tracks")` resolves paths under
  `https://api.spotify.com/v1/`. It sends bearer authorization, accepts JSON,
  supports JSON write bodies, and returns `undefined` for HTTP 204.
- HTTP errors include the status and Spotify's message. HTTP 429 waits for
  `Retry-After` before retrying, with three retries by default. A missing or invalid
  header falls back to one second; exhaustion throws a rate-limit error. Network
  failures and other HTTP errors are not automatically retried.
- `getAll<T>(path)` follows `next` links and returns every item in order. It checks
  page envelopes and rejects repeated pages and URLs outside the Spotify API.
  Callers supply the item type; per-endpoint item validation belongs with the
  future Spotify tools.
- Inject `fetch` and optionally `sleep` for deterministic HTTP tests.

Use Spotify's current endpoints in subsequent tickets: `/playlists/{id}/items`,
`POST /me/playlists`, and `/me/library` for library writes.

## Local data

Keep tokens, configuration, and the library database under
`~/.config/spotify-mcp/`, outside the repository. `.gitignore` also excludes local
agent state, dependencies, build output, environment files, credential files, and
SQLite data. Use only synthetic fixtures in the repository.

## References and next work

- [Spotify playlist creation](https://developer.spotify.com/documentation/web-api/reference/create-playlist)
- [Spotify playlist additions](https://developer.spotify.com/documentation/web-api/reference/add-items-to-playlist)

- [Spotify catalog search](https://developer.spotify.com/documentation/web-api/reference/search)
- [Last.fm tag charts](https://www.last.fm/api/show/tag.getTopTracks)
- [Last.fm similar tracks](https://www.last.fm/api/show/track.getSimilar)

- [Official MCP SDK stdio guide](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio)
- [Spotify API calls](https://developer.spotify.com/documentation/web-api/concepts/api-calls)
- [Spotify rate limits](https://developer.spotify.com/documentation/web-api/concepts/rate-limits)
- [Spotify PKCE login](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow)
- [Spotify token refresh](https://developer.spotify.com/documentation/web-api/tutorials/refreshing-tokens)
- [Spotify saved tracks](https://developer.spotify.com/documentation/web-api/reference/get-users-saved-tracks)
- [Spotify artist metadata](https://developer.spotify.com/documentation/web-api/reference/get-an-artist)

Planned next: shared agent workflow instructions and end-to-end verification
from Claude Code and Codex.
