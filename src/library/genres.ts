/** Broad genres, checked in order: the first pattern a tag matches wins. */
const RULES: [genre: string, pattern: RegExp][] = [
  // Rock with metal influence is broader than metal.
  ["Rock", /(alternative|nu|funk|rap) metal|rap rock|funk rock/],
  ["Metal", /metal(?!l)|sludge|\bdoom\b|djent|deathcore|grindcore|thrash/],
  [
    "Hip-Hop",
    /hip[- ]?hop|\brap\b|rapper|\btrap\b(?! edm)|grime|boom bap|\bdrill\b|crunk|hyphy|dirty south/,
  ],
  [
    "Indie & Alternative",
    /indie|alternative (?!r&b|dance|pop$)|^alternative$|post-punk|dance-punk|new wave|shoegaze|(dream|noise|jangle|chamber|psychedelic|art|ambient|baroque|hypnagogic) pop|britpop|neo-?psychedeli|post-rock|math rock|noise rock|art rock|slowcore|lo-fi$|grunge|(electronic|experimental|garage) rock|madchester|baggy|slacker/,
  ],
  [
    "Dance & Electronic",
    /house|amapiano|gqom|techno|trance|electro(?!pop)|electronica?\b|\bedm\b|\bidm\b|dubstep|drum and bass|jungle|breaks?(beat)?\b|(uk|future|speed) garage|^garage$|2-step|bassline|uk funky|future bass|trip hop|downtempo|chillwave|synthwave|\brave\b|french touch|leftfield|big beat|wonky|glitch|^dance$|^club$|(alternative|indie) dance|dance music|moombahton|nu[- ]disco|chill-?out|vaporwave/,
  ],
  ["Punk", /punk|hardcore|screamo|\bemo\b|\bska\b|2 tone/],
  [
    "Reggae, African & Latin",
    /reggae|\bdub\b|dancehall|ragga|\bafro|african|highlife|latin|salsa|cumbia|bossa|samba|\bmpb\b|soca|bhangra|bollywood|worldbeat|^world/,
  ],
  [
    "Folk & Country",
    /folk|country|americana|bluegrass|singer-songwriter|(?<!blues )\bacoustic\b/,
  ],
  ["Rock", /\brock\b|krautrock|rockabilly|psychedelic$|power pop/],
  ["Jazz & Blues", /jazz|\bblues\b(?! and)|swing|bebop|big band/],
  [
    "R&B, Soul & Funk",
    /r&b|r'n'b|rhythm and blues|soul|funk|disco|motown|boogie|gospel|new jack/,
  ],
  ["Pop", /pop\b|boy band|girl group|schlager/],
  [
    "Ambient & Classical",
    /ambient|classical|new age|drone|soundtrack|film score|orchestral|minimalism|modern classical/,
  ],
];

/**
 * Picks one broad genre from an artist's tags, weighted by their votes.
 * Returns null when no tag names a genre, rather than guessing.
 */
export function broadGenre(
  tags: { normalized: string; count: number }[],
): string | null {
  const votes = new Map<string, number>();
  for (const { normalized, count } of tags) {
    const rule = RULES.find(([, pattern]) => pattern.test(normalized));
    if (rule) votes.set(rule[0], (votes.get(rule[0]) ?? 0) + count);
  }
  return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}
