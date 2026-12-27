export interface ArtistTag {
  name: string;
  normalized: string;
  count: number;
  url: string;
}

export interface TagLookup {
  key: string;
  artist: string;
  tags: ArtistTag[];
  sourceUrl: string;
  fetchedAt: number;
  expiresAt: number;
  notFound: boolean;
}

export interface TagEvidence extends ArtistTag {
  source: "MusicBrainz";
  level: "artist";
  source_url: string;
  fetched_at: string;
  expires_at: string;
  stale: boolean;
}

export function normalizeTag(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}
