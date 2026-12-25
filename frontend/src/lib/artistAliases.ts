import type { Track } from "$lib/types";
import { parseArtists } from "$lib/utils/formatters";

const groups = [
  ["Тату", "t.A.T.u.", "Tatu"],
  ["Каста", "Kasta"],
];

function aliasKey(name: string) {
  return name.toLowerCase().replace(/[.\s]/g, "");
}

const aliases = new Map(
  groups.flatMap((group) =>
    group.map((name) => [aliasKey(name), group] as const),
  ),
);

export function artistName(name: string) {
  return aliases.get(aliasKey(name))?.[0] ?? name;
}

const artistsByTrack = new WeakMap<Track, readonly string[]>();

export function artistNames(track: Track): readonly string[] {
  const cached = artistsByTrack.get(track);
  if (cached) return cached;
  const names = parseArtists(track.artist).map(artistName);
  const unique = names.length > 1 ? [...new Set(names)] : names;
  artistsByTrack.set(track, unique);
  return unique;
}

export function searchArtistNames(credits: string) {
  return parseArtists(credits).flatMap(
    (name) => aliases.get(aliasKey(name)) ?? [],
  );
}
