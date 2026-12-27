import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { CONFIG_DIRECTORY } from "../auth/config.js";
import { PreviewStore } from "../playlist/store.js";
import type { CatalogItem } from "../spotify/catalog.js";
import { normalizeTag, type TagEvidence, type TagLookup } from "./tags.js";

export interface CachedArtist {
  id: string;
  name: string;
  genres: string[];
}
export interface CachedTrack {
  uri: string;
  id: string;
  title: string;
  album: string;
  year: number | null;
  addedAt: string;
  artists: { id: string; name: string }[];
}
export interface LibraryTrack extends CachedTrack {
  genres: string[];
  tags: TagEvidence[];
  liked: boolean;
  /** Names of the saved playlists that contain this song. */
  playlists: string[];
}
export type LibrarySource = "all" | "liked" | "playlists";
/** A playlist to save. Null tracks keep the songs already saved for it. */
export interface CachedPlaylist {
  id: string;
  name: string;
  snapshot: string | null;
  readable: boolean;
  tracks: CachedTrack[] | null;
}
export interface ArtistProfile {
  id: string;
  name: string;
  mbid: string | null;
  tags: { name: string; count: number }[];
}
export interface LibraryFilters {
  genre?: string | undefined;
  artist?: string | undefined;
  year?: number | undefined;
  added_after?: string | undefined;
  limit: number;
  offset: number;
  uri?: string | undefined;
  artist_id?: string | undefined;
  tag?: string | undefined;
  tags?: string[] | undefined;
  source?: LibrarySource | undefined;
  in_playlists?: string[] | undefined;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class LibraryCache {
  private constructor(
    private readonly database: DatabaseSync,
    readonly path: string,
  ) {}

  static async open(directory = CONFIG_DIRECTORY): Promise<LibraryCache> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    // Lazy loading keeps SQLite's experimental warning out of server startup.
    const { DatabaseSync } = await import("node:sqlite");
    const path = join(directory, "library.sqlite");
    const database = new DatabaseSync(path);
    try {
      await chmod(path, 0o600);
      database.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS artists (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, genres TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tracks (
          uri TEXT PRIMARY KEY, spotify_id TEXT NOT NULL, title TEXT NOT NULL,
          album TEXT NOT NULL, year INTEGER, added_at TEXT NOT NULL, full_run TEXT
        );
        CREATE TABLE IF NOT EXISTS track_artists (
          track_uri TEXT NOT NULL REFERENCES tracks(uri) ON DELETE CASCADE,
          artist_id TEXT NOT NULL REFERENCES artists(id), position INTEGER NOT NULL,
          PRIMARY KEY (track_uri, artist_id)
        );
        CREATE INDEX IF NOT EXISTS tracks_added ON tracks(added_at DESC, uri);
        CREATE INDEX IF NOT EXISTS artist_tracks ON track_artists(artist_id);
        CREATE TABLE IF NOT EXISTS sync_state (
          id INTEGER PRIMARY KEY CHECK (id = 1), completed_at TEXT NOT NULL, latest_added_at TEXT
        );
        CREATE TABLE IF NOT EXISTS sync_lock (
          id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, pid INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS genre_support (
          id INTEGER PRIMARY KEY CHECK (id = 1), omitted_samples INTEGER NOT NULL,
          field_seen INTEGER NOT NULL
        );
        -- Named for the original tag source. They now hold MusicBrainz tags, and
        -- keep their names so existing libraries need no migration.
        CREATE TABLE IF NOT EXISTS lastfm_lookups (
          cache_key TEXT PRIMARY KEY, level TEXT NOT NULL CHECK (level IN ('track', 'artist')),
          artist TEXT NOT NULL, title TEXT, tags TEXT NOT NULL, source_url TEXT NOT NULL,
          fetched_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, not_found INTEGER NOT NULL, allow_stale INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS lastfm_artist_links (
          artist_id TEXT PRIMARY KEY REFERENCES artists(id) ON DELETE CASCADE,
          lookup_key TEXT NOT NULL REFERENCES lastfm_lookups(cache_key)
        );
        CREATE TABLE IF NOT EXISTS playlists (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, snapshot TEXT,
          readable INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS playlist_sync (
          id INTEGER PRIMARY KEY CHECK (id = 1), completed_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS playlist_tracks (
          playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
          track_uri TEXT NOT NULL REFERENCES tracks(uri) ON DELETE CASCADE,
          position INTEGER NOT NULL, PRIMARY KEY (playlist_id, track_uri)
        );
        CREATE INDEX IF NOT EXISTS track_playlists ON playlist_tracks(track_uri);
      `);
      database.exec("BEGIN IMMEDIATE");
      try {
        const columns = database
          .prepare("PRAGMA table_info(lastfm_lookups)")
          .all();
        if (!columns.some((column) => column.name === "allow_stale"))
          database.exec(
            "ALTER TABLE lastfm_lookups ADD COLUMN allow_stale INTEGER NOT NULL DEFAULT 0",
          );
        // Songs saved before playlists were supported all came from Liked Songs.
        if (
          !database
            .prepare("PRAGMA table_info(tracks)")
            .all()
            .some((column) => column.name === "liked")
        )
          database.exec(
            "ALTER TABLE tracks ADD COLUMN liked INTEGER NOT NULL DEFAULT 1",
          );
        // Discard caches from the retired Last.fm source.
        database.exec(`
          DROP TABLE IF EXISTS lastfm_track_links;
          DROP TABLE IF EXISTS lastfm_discovery;
          DELETE FROM lastfm_artist_links WHERE lookup_key NOT LIKE 'musicbrainz:%';
          DELETE FROM lastfm_lookups WHERE cache_key NOT LIKE 'musicbrainz:%';
        `);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      return new LibraryCache(database, path);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }

  playlistPreviews(): PreviewStore {
    return new PreviewStore(this.database);
  }

  private transaction<T>(action: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const value = action();
      this.database.exec("COMMIT");
      return value;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  acquireSync(owner: string): void {
    this.transaction(() => {
      const current = this.database
        .prepare("SELECT pid FROM sync_lock WHERE id = 1")
        .get();
      if (current && processAlive(Number(current.pid))) {
        throw new Error(
          "A library sync or enrichment is already running. Wait for it to finish, then retry.",
        );
      }
      this.database
        .prepare(
          "INSERT OR REPLACE INTO sync_lock (id, owner, pid) VALUES (1, ?, ?)",
        )
        .run(owner, process.pid);
    });
  }

  releaseSync(owner: string): void {
    this.database
      .prepare("DELETE FROM sync_lock WHERE id = 1 AND owner = ?")
      .run(owner);
  }

  state(): { completedAt: string; latestAddedAt: string | null } | null {
    const row = this.database
      .prepare(
        "SELECT completed_at, latest_added_at FROM sync_state WHERE id = 1",
      )
      .get();
    return row
      ? {
          completedAt: String(row.completed_at),
          latestAddedAt:
            row.latest_added_at === null ? null : String(row.latest_added_at),
        }
      : null;
  }

  /** Whether a song is in Liked Songs. */
  hasTrack(uri: string): boolean {
    return (
      this.database
        .prepare("SELECT 1 FROM tracks WHERE uri = ? AND liked = 1")
        .get(uri) !== undefined
    );
  }

  hasArtist(id: string): boolean {
    return (
      this.database.prepare("SELECT 1 FROM artists WHERE id = ?").get(id) !==
      undefined
    );
  }

  skipGenreLookups(): boolean {
    const row = this.database
      .prepare(
        "SELECT omitted_samples, field_seen FROM genre_support WHERE id = 1",
      )
      .get();
    return Boolean(
      row && Number(row.field_seen) === 0 && Number(row.omitted_samples) >= 3,
    );
  }

  recordGenreResponse(hasField: boolean): void {
    this.database
      .prepare(`INSERT INTO genre_support (id, omitted_samples, field_seen) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET omitted_samples = CASE WHEN excluded.field_seen = 1 THEN 0
        ELSE genre_support.omitted_samples + 1 END,
        field_seen = MAX(genre_support.field_seen, excluded.field_seen)`)
      .run(hasField ? 0 : 1, hasField ? 1 : 0);
  }

  genreCoverage() {
    const row = this.database
      .prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(EXISTS (SELECT 1 FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
        WHERE ta.track_uri = t.uri AND json_array_length(a.genres) > 0)), 0) AS tagged FROM tracks t`)
      .get();
    return {
      total_tracks: Number(row?.total ?? 0),
      tracks_with_genres: Number(row?.tagged ?? 0),
      spotify_genres_omitted: this.skipGenreLookups(),
    };
  }

  saveArtist(artist: CachedArtist): void {
    this.database
      .prepare(`INSERT INTO artists (id, name, genres) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, genres = excluded.genres`)
      .run(artist.id, artist.name, JSON.stringify(artist.genres));
  }

  saveTracks(tracks: CachedTrack[], fullRun: string | null): number {
    return this.transaction(() => {
      let added = 0;
      const upsert =
        this.database.prepare(`INSERT INTO tracks (uri, spotify_id, title, album, year, added_at, full_run)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(uri) DO UPDATE SET
        spotify_id = excluded.spotify_id, title = excluded.title, album = excluded.album,
        year = excluded.year, added_at = excluded.added_at, liked = 1, full_run = COALESCE(excluded.full_run, tracks.full_run)`);
      const removeArtists = this.database.prepare(
        "DELETE FROM track_artists WHERE track_uri = ?",
      );
      const addArtist = this.database.prepare(
        "INSERT INTO track_artists (track_uri, artist_id, position) VALUES (?, ?, ?)",
      );
      for (const track of tracks) {
        if (!this.hasTrack(track.uri)) added++;
        upsert.run(
          track.uri,
          track.id,
          track.title,
          track.album,
          track.year,
          track.addedAt,
          fullRun,
        );
        removeArtists.run(track.uri);
        track.artists.forEach((artist, index) => {
          addArtist.run(track.uri, artist.id, index);
        });
      }
      return added;
    });
  }

  finishSync(
    completedAt: string,
    latestAddedAt: string | null,
    fullRun: string | null,
  ): number {
    return this.transaction(() => {
      const removed =
        fullRun === null
          ? 0
          : Number(
              this.database
                .prepare(
                  "UPDATE tracks SET liked = 0 WHERE liked = 1 AND (full_run IS NULL OR full_run <> ?)",
                )
                .run(fullRun).changes,
            );
      this.removeUnusedTracks();
      this.database
        .prepare(`INSERT INTO sync_state (id, completed_at, latest_added_at) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET completed_at = excluded.completed_at, latest_added_at = excluded.latest_added_at`)
        .run(completedAt, latestAddedAt);
      return removed;
    });
  }

  private removeUnusedTracks(): void {
    this.database.exec(`DELETE FROM tracks WHERE liked = 0 AND NOT EXISTS (
      SELECT 1 FROM playlist_tracks p WHERE p.track_uri = tracks.uri)`);
  }

  /** Snapshots of saved playlists, used to skip ones that haven't changed. */
  playlistSnapshots(): Map<string, string | null> {
    return new Map(
      this.database
        .prepare("SELECT id, snapshot FROM playlists WHERE readable = 1")
        .all()
        .map((row) => [
          String(row.id),
          row.snapshot === null ? null : String(row.snapshot),
        ]),
    );
  }

  /** Replaces every saved playlist in one step, so a failure changes nothing. */
  savePlaylists(playlists: CachedPlaylist[], syncedAt: string): void {
    this.transaction(() => {
      const ids = JSON.stringify(playlists.map((playlist) => playlist.id));
      this.database
        .prepare(
          "DELETE FROM playlists WHERE id NOT IN (SELECT value FROM json_each(?))",
        )
        .run(ids);
      const savePlaylist =
        this.database.prepare(`INSERT INTO playlists (id, name, snapshot, readable)
        VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name,
        snapshot = excluded.snapshot, readable = excluded.readable`);
      const clear = this.database.prepare(
        "DELETE FROM playlist_tracks WHERE playlist_id = ?",
      );
      // Existing songs keep their details, including when they were liked.
      const addTrack =
        this.database.prepare(`INSERT OR IGNORE INTO tracks (uri, spotify_id, title, album, year, added_at, liked)
        VALUES (?, ?, ?, ?, ?, ?, 0)`);
      const addArtist = this.database.prepare(
        "INSERT OR IGNORE INTO artists (id, name, genres) VALUES (?, ?, '[]')",
      );
      const credit = this.database.prepare(
        "INSERT OR IGNORE INTO track_artists (track_uri, artist_id, position) VALUES (?, ?, ?)",
      );
      const place = this.database.prepare(
        "INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_uri, position) VALUES (?, ?, ?)",
      );
      for (const playlist of playlists) {
        savePlaylist.run(
          playlist.id,
          playlist.name,
          playlist.snapshot,
          Number(playlist.readable),
        );
        if (playlist.readable && playlist.tracks === null) continue;
        clear.run(playlist.id);
        playlist.tracks?.forEach((track, position) => {
          const { changes } = addTrack.run(
            track.uri,
            track.id,
            track.title,
            track.album,
            track.year,
            track.addedAt,
          );
          if (changes)
            track.artists.forEach((artist, index) => {
              addArtist.run(artist.id, artist.name);
              credit.run(track.uri, artist.id, index);
            });
          place.run(playlist.id, track.uri, position);
        });
      }
      this.removeUnusedTracks();
      this.linkKnownArtistTags();
      this.database
        .prepare(
          "INSERT OR REPLACE INTO playlist_sync (id, completed_at) VALUES (1, ?)",
        )
        .run(syncedAt);
    });
  }

  /** What the saved playlists cover, or null before the first playlist sync. */
  playlistCoverage() {
    const row = this.database
      .prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(readable), 0) AS readable,
        (SELECT completed_at FROM playlist_sync WHERE id = 1) AS synced_at,
        (SELECT COUNT(DISTINCT track_uri) FROM playlist_tracks) AS songs,
        (SELECT COUNT(*) FROM tracks WHERE liked = 0) AS not_liked FROM playlists`)
      .get();
    if (!row?.synced_at) return null;
    return {
      searchable: Number(row?.readable),
      not_readable: Number(row?.total) - Number(row?.readable),
      songs: Number(row?.songs),
      songs_not_in_liked: Number(row?.not_liked),
      last_synced_at: String(row?.synced_at),
    };
  }

  /** Throws when a playlist has no saved songs to search. */
  requirePlaylists(ids: string[]): void {
    const saved = this.playlistSnapshots();
    const missing = ids.filter((id) => !saved.has(id));
    if (missing.length)
      throw new Error(
        `These playlists aren't saved: ${missing.join(", ")}. Run sync_library, then retry. Playlists the user only follows can't be read.`,
      );
  }

  /** URIs of the songs in Liked Songs and/or the given playlists. */
  songUris(liked: boolean, playlists: "all" | string[]): Set<string> {
    const all = playlists === "all";
    return new Set(
      this.database
        .prepare(`SELECT uri FROM tracks WHERE (? AND liked = 1)
          OR uri IN (SELECT track_uri FROM playlist_tracks
            WHERE ? OR playlist_id IN (SELECT value FROM json_each(?)))`)
        .all(Number(liked), Number(all), JSON.stringify(all ? [] : playlists))
        .map((row) => String(row.uri)),
    );
  }

  /** Names of saved playlists, split by whether Spotify lets the app read them. */
  playlistNames(): { readable: string[]; not_readable: string[] } {
    const rows = this.database
      .prepare("SELECT name, readable FROM playlists ORDER BY name, id")
      .all();
    const names = (readable: number) =>
      rows
        .filter((row) => Number(row.readable) === readable)
        .map((row) => String(row.name));
    return { readable: names(1), not_readable: names(0) };
  }

  /** Number of Liked Songs. */
  count(): number {
    return Number(
      this.database
        .prepare("SELECT COUNT(*) AS total FROM tracks WHERE liked = 1")
        .get()?.total ?? 0,
    );
  }

  readTagLookup(key: string, now = Date.now()): TagLookup | null {
    const row = this.database
      .prepare(
        "SELECT * FROM lastfm_lookups WHERE cache_key = ? AND expires_at > ?",
      )
      .get(key, now);
    return row ? this.lookupFromRow(row) : null;
  }

  enrichmentArtists(): { id: string; name: string }[] {
    return this.database
      .prepare(`SELECT DISTINCT a.id, a.name FROM artists a
      JOIN track_artists ta ON ta.artist_id = a.id ORDER BY a.name, a.id`)
      .all()
      .map((row) => ({ id: String(row.id), name: String(row.name) }));
  }

  /** Library artists with their MusicBrainz identity and tags, when known. */
  artistProfiles(): ArtistProfile[] {
    return this.database
      .prepare(`SELECT DISTINCT a.id, a.name, l.tags, l.source_url FROM artists a
      JOIN track_artists ta ON ta.artist_id = a.id
      LEFT JOIN lastfm_artist_links k ON k.artist_id = a.id AND k.lookup_key LIKE 'musicbrainz:%'
      LEFT JOIN lastfm_lookups l ON l.cache_key = k.lookup_key ORDER BY a.name, a.id`)
      .all()
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        mbid: String(row.source_url).split("/artist/")[1] ?? null,
        tags: row.tags === null ? [] : JSON.parse(String(row.tags)),
      }));
  }

  identityTracks(): (CatalogItem & {
    liked: boolean;
    artist_ids: string[];
  })[] {
    const artists = new Map<string, { names: string[]; ids: string[] }>();
    const rows = this.database
      .prepare(
        `SELECT ta.track_uri, a.id, a.name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id ORDER BY ta.track_uri, ta.position`,
      )
      .all();
    for (const row of rows) {
      const uri = String(row.track_uri);
      const credits = artists.get(uri) ?? { names: [], ids: [] };
      credits.names.push(String(row.name));
      credits.ids.push(String(row.id));
      artists.set(uri, credits);
    }
    return this.database
      .prepare(
        "SELECT uri, title, album, year, liked FROM tracks ORDER BY added_at DESC, uri ASC",
      )
      .all()
      .map((row) => ({
        type: "track",
        uri: String(row.uri),
        name: String(row.title),
        artists: artists.get(String(row.uri))?.names ?? [],
        artist_ids: artists.get(String(row.uri))?.ids ?? [],
        liked: Number(row.liked) === 1,
        album: String(row.album),
        year: row.year === null ? null : Number(row.year),
      }));
  }

  private lookupFromRow(row: Record<string, unknown>): TagLookup {
    return {
      key: String(row.cache_key),
      artist: String(row.artist),
      tags: JSON.parse(String(row.tags)) as TagLookup["tags"],
      sourceUrl: String(row.source_url),
      fetchedAt: Number(row.fetched_at),
      expiresAt: Number(row.expires_at),
      notFound: Number(row.not_found) === 1,
    };
  }

  saveTagLookup(lookup: TagLookup): void {
    this.database
      .prepare(`INSERT INTO lastfm_lookups
      (cache_key, level, artist, tags, source_url, fetched_at, expires_at, not_found, allow_stale)
      VALUES (?, 'artist', ?, ?, ?, ?, ?, ?, 1) ON CONFLICT(cache_key) DO UPDATE SET
      artist = excluded.artist, tags = excluded.tags, source_url = excluded.source_url,
      fetched_at = excluded.fetched_at, expires_at = excluded.expires_at, not_found = excluded.not_found`)
      .run(
        lookup.key,
        lookup.artist,
        JSON.stringify(lookup.tags),
        lookup.sourceUrl,
        lookup.fetchedAt,
        lookup.expiresAt,
        Number(lookup.notFound),
      );
  }

  linkArtistTags(artistId: string, key: string): void {
    this.database
      .prepare(`INSERT INTO lastfm_artist_links (artist_id, lookup_key) VALUES (?, ?)
      ON CONFLICT(artist_id) DO UPDATE SET lookup_key = excluded.lookup_key`)
      .run(artistId, key);
  }

  /** Links artists whose tags were looked up before they joined the library. */
  linkKnownArtistTags(): void {
    this.database.exec(`INSERT OR IGNORE INTO lastfm_artist_links (artist_id, lookup_key)
      SELECT a.id, l.cache_key FROM artists a
      JOIN lastfm_lookups l ON l.cache_key = 'musicbrainz:artist:' || a.id`);
  }

  private tagsForTrack(uri: string, now: number): TagEvidence[] {
    const rows = this.database
      .prepare(`SELECT DISTINCT l.* FROM track_artists ta
      JOIN lastfm_artist_links a ON a.artist_id = ta.artist_id
      JOIN lastfm_lookups l ON l.cache_key = a.lookup_key
      WHERE ta.track_uri = ? ORDER BY ta.position`)
      .all(uri);
    return rows.flatMap((row) => {
      const lookup = this.lookupFromRow(row);
      return lookup.tags.map((tag) => ({
        ...tag,
        source: "MusicBrainz" as const,
        level: "artist" as const,
        source_url: lookup.sourceUrl,
        fetched_at: new Date(lookup.fetchedAt).toISOString(),
        expires_at: new Date(lookup.expiresAt).toISOString(),
        stale: lookup.expiresAt <= now,
      }));
    });
  }

  tagCoverage(now = Date.now()) {
    const tracks = this.database
      .prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(EXISTS (
        SELECT 1 FROM track_artists ta JOIN lastfm_artist_links a ON a.artist_id = ta.artist_id
        JOIN lastfm_lookups l ON l.cache_key = a.lookup_key
        WHERE ta.track_uri = t.uri AND json_array_length(l.tags) > 0)), 0) AS tagged FROM tracks t`)
      .get();
    const artists = this.database
      .prepare(`SELECT COUNT(*) AS total, COUNT(l.cache_key) AS recorded,
        COALESCE(SUM(json_array_length(l.tags) > 0), 0) AS tagged,
        COALESCE(SUM(l.not_found), 0) AS not_found,
        COALESCE(SUM(l.expires_at <= ?), 0) AS stale
      FROM (SELECT DISTINCT artist_id FROM track_artists) ar
      LEFT JOIN lastfm_artist_links a ON a.artist_id = ar.artist_id
      LEFT JOIN lastfm_lookups l ON l.cache_key = a.lookup_key`)
      .get(now);
    const total = Number(tracks?.total ?? 0);
    const tagged = Number(tracks?.tagged ?? 0);
    const recorded = Number(artists?.recorded ?? 0);
    return {
      total_tracks: total,
      tracks_with_artist_tags: tagged,
      artist_tag_coverage_percent: total
        ? Math.round((tagged / total) * 1_000) / 10
        : 0,
      artists: {
        total: Number(artists?.total ?? 0),
        recorded,
        tagged: Number(artists?.tagged ?? 0),
        not_found: Number(artists?.not_found ?? 0),
        stale: Number(artists?.stale ?? 0),
        unprocessed: Number(artists?.total ?? 0) - recorded,
      },
    };
  }

  query(
    filters: LibraryFilters,
    now = Date.now(),
  ): { total: number; tracks: LibraryTrack[] } {
    const conditions: string[] = [];
    const values: SQLInputValue[] = [];
    if (filters.uri) {
      conditions.push("t.uri = ?");
      values.push(filters.uri);
    }
    if (filters.artist_id) {
      conditions.push(
        "EXISTS (SELECT 1 FROM track_artists ta WHERE ta.track_uri = t.uri AND ta.artist_id = ?)",
      );
      values.push(filters.artist_id);
    }
    if (filters.source === "liked") conditions.push("t.liked = 1");
    if (filters.source === "playlists")
      conditions.push(
        "EXISTS (SELECT 1 FROM playlist_tracks p WHERE p.track_uri = t.uri)",
      );
    if (filters.in_playlists?.length) {
      conditions.push(`EXISTS (SELECT 1 FROM playlist_tracks p WHERE p.track_uri = t.uri
        AND p.playlist_id IN (SELECT value FROM json_each(?)))`);
      values.push(JSON.stringify(filters.in_playlists));
    }
    for (const filterTag of filters.tags ??
      (filters.tag ? [filters.tag] : [])) {
      conditions.push(`EXISTS (SELECT 1 FROM track_artists ta
        JOIN lastfm_artist_links a ON a.artist_id = ta.artist_id
        JOIN lastfm_lookups l ON l.cache_key = a.lookup_key, json_each(l.tags) tag
        WHERE ta.track_uri = t.uri AND instr(json_extract(tag.value, '$.normalized'), ?) > 0)`);
      values.push(normalizeTag(filterTag));
    }
    if (filters.genre) {
      conditions.push(`EXISTS (SELECT 1 FROM track_artists ta JOIN artists a ON a.id = ta.artist_id,
        json_each(a.genres) genre WHERE ta.track_uri = t.uri AND instr(lower(genre.value), lower(?)) > 0)`);
      values.push(filters.genre);
    }
    if (filters.artist) {
      conditions.push(`EXISTS (SELECT 1 FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
        WHERE ta.track_uri = t.uri AND instr(lower(a.name), lower(?)) > 0)`);
      values.push(filters.artist);
    }
    if (filters.year !== undefined) {
      conditions.push("t.year = ?");
      values.push(filters.year);
    }
    if (filters.added_after) {
      conditions.push("t.added_at > ?");
      values.push(filters.added_after);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const total = Number(
      this.database
        .prepare(`SELECT COUNT(*) AS total FROM tracks t ${where}`)
        .get(...values)?.total ?? 0,
    );
    const rows = this.database
      .prepare(
        `SELECT t.* FROM tracks t ${where} ORDER BY t.added_at DESC, t.uri ASC LIMIT ? OFFSET ?`,
      )
      .all(...values, filters.limit, filters.offset);
    const artistsQuery =
      this.database.prepare(`SELECT a.id, a.name, a.genres FROM track_artists ta
      JOIN artists a ON a.id = ta.artist_id WHERE ta.track_uri = ? ORDER BY ta.position`);
    const playlistsQuery =
      this.database.prepare(`SELECT p.name FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id
      WHERE pt.track_uri = ? ORDER BY p.name, p.id`);
    const tracks = rows.map((row): LibraryTrack => {
      const artists = artistsQuery.all(String(row.uri));
      return {
        uri: String(row.uri),
        id: String(row.spotify_id),
        title: String(row.title),
        album: String(row.album),
        year: row.year === null ? null : Number(row.year),
        addedAt: String(row.added_at),
        artists: artists.map((artist) => ({
          id: String(artist.id),
          name: String(artist.name),
        })),
        genres: [
          ...new Set(
            artists.flatMap(
              (artist) => JSON.parse(String(artist.genres)) as string[],
            ),
          ),
        ],
        tags: this.tagsForTrack(String(row.uri), now),
        liked: Number(row.liked) === 1,
        playlists: playlistsQuery
          .all(String(row.uri))
          .map((playlist) => String(playlist.name)),
      };
    });
    return { total, tracks };
  }
}
