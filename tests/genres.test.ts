import { expect, it } from "vitest";
import { broadGenre } from "../src/library/genres.js";

const genre = (tags: Record<string, number>) =>
  broadGenre(
    Object.entries(tags).map(([normalized, count]) => ({ normalized, count })),
  );

it.each([
  ["hard rock", "Rock"],
  ["alternative metal", "Rock"],
  ["death metal", "Metal"],
  ["alternative rock", "Indie & Alternative"],
  ["alternative hip hop", "Hip-Hop"],
  ["trap edm", "Dance & Electronic"],
  ["alternative r&b", "R&B, Soul & Funk"],
  ["alternative dance", "Dance & Electronic"],
  ["afro house", "Dance & Electronic"],
  ["afrobeats", "Reggae, African & Latin"],
  ["electropop", "Pop"],
  ["dubstep", "Dance & Electronic"],
  ["dub", "Reggae, African & Latin"],
  ["folk rock", "Folk & Country"],
  ["blues rock", "Rock"],
  ["jazz fusion", "Jazz & Blues"],
  ["pop punk", "Punk"],
])("Given the tag %s, then the genre is %s", (tag, expected) => {
  expect(genre({ [tag]: 1 })).toBe(expected);
});

it("Given mixed tags, then related tags add up and tags that aren't genres are ignored", () => {
  expect(genre({ pop: 5, house: 3, techno: 3, british: 90 })).toBe(
    "Dance & Electronic",
  );
  expect(genre({ british: 9, "female vocals": 4 })).toBeNull();
  expect(genre({})).toBeNull();
});
