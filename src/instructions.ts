/**
 * Sent to every client at connect time, so keep it short (under 300 words).
 * Codex does not surface MCP prompts and recommends that the first 512
 * characters stand alone: the first paragraph carries the whole flow.
 */
export const SERVER_INSTRUCTIONS = `Building a playlist: 1) get_library with limit 1 to check the cache and tag coverage; 2) get_library with a tag filter, or discover_tracks; 3) resolve_tracks for your own catalog suggestions; 4) create_playlist, which only previews; 5) show the full preview, then call commit_playlist only after the user explicitly approves it in chat. The original request is not approval. Never dump the whole library. Tags are community labels, not measured tempo or BPM.

Details:
- Library: get_library and discover_tracks search Liked Songs and all of the user's own playlists; narrow with source or in_playlists. Always filter get_library and page with limit/offset. If it reports needs_sync or that playlists are not saved, run sync_library first. If tag coverage is low, say so. \`pnpm enrich:all\` in a terminal improves it.
- Discovery: discover_tracks takes up to five tags and five examples (an artist, with or without a title), or a playlist_id for songs like that playlist. Several tags must all match, so start with one or two. If it returns too few, suggest catalog songs yourself, using the similar artists it lists.
- Suggestions: pass artist/title ideas of your own through resolve_tracks. Use only matched URIs; never invent one or use unresolved tracks.
- Preview: show every track in order with its library, playlist or catalog label, plus removed duplicates, songs already in the playlist and invalid tracks. For changes, make a new preview and ask again. Playlists are private unless the user asks otherwise.
- Commit: use each preview_id once. If a result is partial or uncertain, report it and do not retry.
- Describing picks: attribute style to community tags, which mostly describe the artist rather than the track. Never state a tempo or BPM as fact.
- Playback: after a commit, play accepts the playlist URI.
`;
