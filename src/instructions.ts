/**
 * Sent to every client at connect time, so keep it short (under 300 words).
 * Codex does not surface MCP prompts and recommends that the first 512
 * characters stand alone: the first paragraph carries the whole flow.
 */
export const SERVER_INSTRUCTIONS = `Building a playlist: 1) get_library with limit 1 to check the cache and tag coverage; 2) get_library with a tag filter, or discover_tracks; 3) resolve_tracks for your own catalog suggestions; 4) create_playlist, which only previews; 5) show the full preview, then call commit_playlist only after the user explicitly approves it in chat. The original request is not approval. Never dump the whole library. Tags are community labels, not measured tempo or BPM.

Details:
- Library: always filter get_library (tag, artist, year, added_after) and page with limit/offset. If it reports needs_sync, run sync_library first. If tag coverage is low, say so. Do not loop enrich_library over the library; the user can run \`pnpm enrich:all\` in a terminal.
- Discovery: discover_tracks takes up to five tags and five example tracks and returns Liked Songs before catalog tracks. Several tags must all match, so start with one or two. Its results with Spotify URIs are already verified. New catalog tracks and example-track matching need a Last.fm Pro key; if it warns about Last.fm, continue with library tags and suggest similar songs yourself.
- Suggestions: pass artist/title ideas of your own through resolve_tracks. Use only matched URIs; never invent one or use unresolved tracks.
- Preview: show every track in order with its library or catalog label, plus removed duplicates and invalid tracks. If the user wants changes, make a new preview and ask again. Playlists are private unless the user asks otherwise.
- Commit: use each preview_id once. If a result is partial or uncertain, report it and do not retry.
- Describing picks: attribute style to community tags, which mostly describe the artist rather than the track. Never state a tempo or BPM as fact.
- Playback: after a commit, play accepts the playlist URI.
`;
