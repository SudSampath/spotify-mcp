/**
 * Sent to every client at connect time, so keep it short (under 300 words).
 * Codex does not surface MCP prompts and recommends that the first 512
 * characters stand alone: the first paragraph carries the whole flow.
 */
export const SERVER_INSTRUCTIONS = `Building a playlist: 1) get_library with limit 1 to check the cache and tag coverage; 2) get_library with a tag filter, or discover_tracks; 3) resolve_tracks for your own catalog suggestions; 4) create_playlist, which only previews; 5) show the full preview, then call commit_playlist only after the user explicitly approves it in chat. The original request is not approval. Never dump the whole library. Tags are community labels, not measured tempo or BPM.

Details:
- Library: get_library and discover_tracks search Liked Songs and the user's own playlists; narrow with source or in_playlists. Page get_library. If it reports needs_sync or unsaved playlists, run sync_library. If tag coverage is low, say so; \`pnpm enrich:all\` in a terminal improves it.
- Discovery: discover_tracks takes tags, examples or a playlist_id. Several tags must all match; start with one or two. If it returns too few, suggest catalog songs yourself.
- Sorted version of a playlist: find new songs with discover_tracks (its playlist_id, source liked), then the catalog, and pass them to sort_playlist. If a name matches several playlists, ask which one.
- Sorting many playlists or Liked Songs into genres: sort_into_genres. Show its plan with sizes and samples instead of every track, and commit only the genres approved.
- Suggestions: use only URIs matched by resolve_tracks; never invent one.
- Preview: show every track in order with its label, plus duplicates, songs already present and invalid tracks. After changes, preview and ask again. Playlists are private unless the user asks otherwise.
- Commit: use each preview_id once. If a result is partial or uncertain, report it and do not retry.
- Describing picks: tags mostly describe the artist, not the track. Never state a tempo or BPM as fact.
- Playback: play accepts the new playlist URI.
`;
