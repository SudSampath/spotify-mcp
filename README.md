# Spotify MCP

Personal Spotify MCP server for Claude Code and Codex, running locally over stdio.
The server has eighteen tools for playback, catalog search and resolution, a local
Liked Songs cache, and style tags and discovery from MusicBrainz and ListenBrainz. It uses the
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

Expected result: eighteen playback, catalog, playlist, library, and discovery tools listed below. The pinned Inspector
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
| `get_playlist_tracks({playlist_id, limit?, offset?})`  | Read songs in a playlist you own or collaborate on, in order, up to 100 per page. Marks songs that are also in Liked Songs.                     |
| `create_playlist({name, description?, uris, public?})` | Prepare a local preview for a new playlist. Defaults to private; no Spotify changes.                                                            |
| `add_to_playlist({playlist_id, uris})`                 | Prepare a local preview of additions to an existing owned or collaborative playlist. No Spotify changes.                                        |
| `sort_playlist({playlist_id, name?, uris?})`           | Prepare a local preview of a new playlist with an existing one's songs grouped by broad genre, plus new songs. No Spotify changes.              |
| `sort_into_genres({liked?, playlists?})`               | Plan one new playlist per broad genre from Liked Songs and any or all playlists. No Spotify changes.                                            |
| `get_preview_tracks({preview_id, limit?, offset?})`    | List the exact songs a preview would write, up to 200 per page.                                                                                 |
| `commit_playlist({preview_id})`                        | Write the exact approved preview: create a playlist if needed, then append tracks in batches of at most 100.                                    |

First use library filtering/discovery and `resolve_tracks` to choose real tracks.
`create_playlist` and `add_to_playlist` accept at most 500 track URIs. They preserve input order, list
removed duplicates and invalid/unavailable URIs, and tag tracks as `library` or
`catalog`. Cached identities are reused; catalog URIs are verified with Spotify.
Only valid, verified tracks enter the preview. An empty preview cannot be committed.
Previews list titles/artists, name, description, visibility, and track count.

**Show the full preview and wait for explicit approval in chat before calling
`commit_playlist`.** Preparing a preview never authorizes committing it. Playlist
addition previews preserve existing items. Songs already in the playlist, including
another release of the same song, are listed under `already_present` and left out.
Spotify does not allow reading playlists you neither own nor collaborate on.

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

`list_playlists`, `create_playlist`, `add_to_playlist`, `sort_playlist`, `sort_into_genres`, and `get_preview_tracks` are annotated read-only
with respect to Spotify. Only `commit_playlist` changes playlists. No tool
deletes, removes, or reorders songs in an existing playlist. Test coverage includes the complete
sync → resolve → preview → commit flow using synthetic data and mocked HTTP.

### Sorted versions of a playlist

Ask for something like "make a sorted version of my Peloton playlist with 15 new songs".
`sort_playlist` reads a playlist you own or collaborate on and previews a **new** private
playlist named `<name> (sorted)`. The original never changes.

- **Every song gets one broad genre:** Rock, Metal, Indie & Alternative, Punk, Hip-Hop,
  Dance & Electronic, R&B, Soul & Funk, Pop, Reggae, African & Latin, Folk & Country,
  Jazz & Blues, or Ambient & Classical. The largest genre comes first, and songs keep their
  original order inside each one.
- **The genre is the lead artist's,** taken from their MusicBrainz tags by vote. A guest's
  genre is used only when the lead artist has none. A song that differs from its artist's
  usual style can land in the wrong group, and nothing measures tempo or energy.
- **Songs with no known genre** are kept in a last group, not dropped or guessed.
- **New songs** (up to 100 `uris`) come from Liked Songs first, then the catalog. They are marked `NEW` at the end of their genre. Songs already
  in the playlist, including other releases, are left out. Artists that were never looked up
  are checked with MusicBrainz first.
- **Limits:** 1,000 songs in total. Repeats are removed. Podcasts, local files and removed
  songs can't be copied; the preview counts both.

### Sort songs into genre playlists

Ask for something like "sort all my playlists into genres" or "sort my Liked Songs and
Shazams by genre". `sort_into_genres` plans one new private playlist per genre, using the
same genres and rules as above.

- **Sources:** Liked Songs and every readable playlist by default. Set `liked` to `false`, or
  set `playlists` to `"none"` or a list of playlist IDs, to narrow it. Playlists you only
  follow can't be read, so the plan names them.
- **The plan** shows each genre's size and up to eight sample songs. Nothing is created until
  you approve it, and you can approve all, some, or none of the genres. Use
  `get_preview_tracks` to see a genre's full list first.
- **Each song appears once,** in one genre or in "unsorted". Songs saved more than once,
  including remasters, are merged, keeping the liked release. Counts add up to the unique total.
- **Large genres** still become one playlist; songs are written 100 at a time. If a write fails
  partway, the result says how many songs were added, and that preview can't be retried.
- **It uses the last sync,** so run `sync_library` first if your music has changed. Running it
  again plans new playlists and doesn't update earlier ones.

## Agent guidance

The server sends short instructions when a client connects: check the library cache
and tag coverage, filter by tag or run `discover_tracks`, verify suggestions with
`resolve_tracks`, preview with `create_playlist`, and call `commit_playlist` only
after explicit approval. They also say that tags are not measured BPM and
that the library should be filtered and paged, never read whole.

The `build_playlist` prompt starts the same flow from arguments:

| Argument         | Meaning                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `description`    | Required. The vibe or genre.                                                                                                     |
| `example_tracks` | Optional. `Artist – Title` entries separated by semicolons.                                                                      |
| `length`         | Optional. Defaults to 25 tracks.                                                                                                 |
| `source`         | Optional. `library-first` (default) fills from Liked Songs and playlists, then the catalog. `catalog-allowed` mixes both freely. |

Claude Code lists MCP prompts as slash commands. Codex reads server instructions but
does not surface MCP prompts (checked 2026-12-26,
[openai/codex#5059](https://github.com/openai/codex/issues/5059)), so the
instructions describe the whole flow on their own, with the essentials in the first
512 characters.

## Saved songs: Liked Songs and playlists

| Tool                                                                                                 | Behavior                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sync_library({full?})`                                                                              | Save Liked Songs and the songs in your own and collaborative playlists. Incremental by default after the first sync; `full: true` re-reads all Liked Songs and removes unliked ones. |
| `get_library({genre?, artist?, tag?, year?, added_after?, source?, in_playlists?, limit?, offset?})` | Search saved songs and read compact lines without calling Spotify.                                                                                                                   |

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
track: `artist – title – year – genres – tags – playlists – uri`, leaving out tags and
playlists when there are none. Long display fields are clipped;
the URI is retained in full and the stored metadata is unchanged. Before the first
completed sync, the tool asks you to run `sync_library`.

Initial sync can take several minutes for a large library, especially when
artist-genre lookups are available. It honors Spotify rate limits and sends MCP
progress notifications when the client requests them. Allow a sufficiently long
tool timeout in your MCP host. Null/unavailable and local-only tracks without
usable Spotify metadata are skipped and counted.

### Playlists

`sync_library` also saves the songs in every playlist you own or collaborate on, so
`get_library` and `discover_tracks` search them together with Liked Songs. A song in several
places appears once, with its playlists named and `(not liked)` when it isn't in Liked Songs.
Set `source` to `liked` or `playlists`, or pass playlist IDs in `in_playlists`, to narrow a
search.

Later syncs read only playlists that changed. If playlists can't be read, Liked Songs still
sync and the previously saved playlist songs are kept. Spotify doesn't allow reading playlists
you only follow, so the sync result names them. After a sync adds artists, run
`pnpm enrich:all` to tag the new ones.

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
MusicBrainz tags are stored separately and can be queried with the `tag` filter.

## Whole-library tagging

Spotify returns no genres for this app, so style tags come from
[MusicBrainz](https://musicbrainz.org), which is free for non-commercial use and needs
no key. After a completed `sync_library`, run this in a terminal outside chat:

```sh
pnpm enrich:all
pnpm enrich:all --status
```

The job looks up each library artist by Spotify link, so identity is exact rather than
guessed from a name, and saves the artist's community tags. Artists without a link
are recorded as not found. Tags describe the artist, not a particular track, and never
measure tempo or BPM. Only tags with positive votes are kept.

Artists are processed in batches of 100, and each finished batch is saved. Ctrl-C
stops safely; rerun to resume. MusicBrainz allows one request per second on average
and often answers 503 when busy, so the job paces itself and retries with backoff.
Tags refresh after 90 days, and empty or not-found results after 30. Expired tags stay
searchable and are marked `(stale)`. `--status` reads local coverage without network
access, and `--data-dir PATH` selects another private data directory.

MusicBrainz asks clients to identify themselves, so the User-Agent header includes
this repository's URL. If you run a fork, set `MUSICBRAINZ_CONTACT` to your own URL or
email.

Earlier versions used Last.fm, which has required a paid subscription to read its data
since 2026-12-01. Tags cached from it are removed when the library opens, and
`~/.config/spotify-mcp/lastfm.json` is no longer read.

## Track discovery

`discover_tracks({tags?, seeds?, playlist_id?, source?, in_playlists?, limit?})` finds saved
songs that fit up to five tags and up to five examples. Supply at least one of either. An
example is an artist, with or without a title. The limit
defaults to 20, maximum 50. For example:

```json
{"tags":["jazz-funk"],"limit":10}
{"seeds":[{"artist":"Herbie Hancock","title":"Chameleon"}],"limit":10}
```

- **Tags** filter the cached library with no network request. Several tags must all match.
- **Examples** rank library artists by two signals: how closely their MusicBrainz tags
  match the example's artist, and how often listeners play them together according to
  [ListenBrainz](https://listenbrainz.org). Both are matched by MusicBrainz ID. An
  example artist outside the library is found through Spotify search by exact name.
- **A playlist** you own fills the remaining example slots with its most frequent artists,
  one song each. The response names the examples used, and leaves out songs already in
  the playlist.
- With tags and examples together, every result must match the tags. Results are capped per artist, and
  leave out the examples themselves and repeat releases of the same song.

Results come only from the library. When there are too few, the response lists similar
artists that aren't in the library and asks the agent to suggest songs and verify them with
`resolve_tracks`. Matches describe an artist's usual style, so an individual track may
differ, and nothing measures tempo or BPM.

The ListenBrainz dataset is an experimental public endpoint and needs no account. If it
is unavailable, tag matching still works and the response includes a warning. Discovery
never changes playlists, playback, or accounts.

## Connect Claude Code and Codex

Finish `pnpm install`, `pnpm build`, and [Spotify login](#connect-your-spotify-account)
first. Then, from this project's directory, register the server with either client or
both:

```sh
claude mcp add --scope user spotify -- "$(command -v node)" "$PWD/dist/index.js"
codex mcp add spotify -- "$(command -v node)" "$PWD/dist/index.js"
```

Both commands save absolute paths, so the server starts from any directory. Rerun them
if Node or this project moves, and run `pnpm build` after pulling changes.

Codex stops a tool call after 60 seconds by default, which is too short for a first
`sync_library`. Raise the limit in `~/.codex/config.toml`:

```toml
[mcp_servers.spotify]
tool_timeout_sec = 600
```

Keep the `command` and `args` lines that `codex mcp add` wrote under the same heading.
Check the connection with `claude mcp list` and `codex mcp list`, then start a new
session. Ask for a playlist in plain language, for example "25 tracks of late-night
jazz-funk like Herbie Hancock – Chameleon, my Liked Songs first".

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

- [MusicBrainz API](https://musicbrainz.org/doc/MusicBrainz_API)
- [Official MCP SDK stdio guide](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio)
- [Spotify API calls](https://developer.spotify.com/documentation/web-api/concepts/api-calls)
- [Spotify rate limits](https://developer.spotify.com/documentation/web-api/concepts/rate-limits)
- [Spotify PKCE login](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow)
- [Spotify token refresh](https://developer.spotify.com/documentation/web-api/tutorials/refreshing-tokens)
- [Spotify saved tracks](https://developer.spotify.com/documentation/web-api/reference/get-users-saved-tracks)
- [Spotify artist metadata](https://developer.spotify.com/documentation/web-api/reference/get-an-artist)

Planned next: shared agent workflow instructions and end-to-end verification
from Claude Code and Codex.
