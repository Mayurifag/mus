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

export function artistNames(credits: string) {
  return new Set(parseArtists(credits).map(artistName));
}

export function searchArtistNames(credits: string) {
  return parseArtists(credits).flatMap(
    (name) => aliases.get(aliasKey(name)) ?? [],
  );
}
