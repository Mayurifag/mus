import { derived, writable } from "svelte/store";
import { selectedTrackIndexes } from "$lib/stores/trackNavigation";
import {
  selectedArtistStore,
  tracksStore,
  trackStore,
} from "$lib/stores/trackStore";
import { artistName, searchArtistNames } from "$lib/artistAliases";
import type { Track } from "$lib/types";
import { displayTrackTitle } from "$lib/utils/categoryMarkers";

const english = "`qwertyuiop[]asdfghjkl;'zxcvbnm,./";
const russian = "ёйцукенгшщзхъфывапролджэячсмитьбю.";

function switchLayout(query: string) {
  const [from, to] = /[а-яё]/.test(query)
    ? [russian, english]
    : [english, russian];
  return Array.from(query, (key) => to[from.indexOf(key)] ?? key).join("");
}

const searchFields = new WeakMap<Track, { title: string; artists: string }>();

function trackMatcher(query: string) {
  const alternate = switchLayout(query);
  const terms = new Set([
    query,
    alternate,
    artistName(query).toLowerCase(),
    artistName(alternate).toLowerCase(),
  ]);
  function match(track: Track) {
    let fields = searchFields.get(track);
    if (!fields) {
      fields = {
        title: displayTrackTitle(track).toLowerCase(),
        artists: [track.artist, ...searchArtistNames(track.artist)]
          .join("\n")
          .toLowerCase(),
      };
      searchFields.set(track, fields);
    }
    if (fields.title.includes(query) || fields.title.includes(alternate))
      return true;
    for (const term of terms) if (fields.artists.includes(term)) return true;
    return false;
  }
  return { match, alternate, terms };
}

export const searchText = writable("");
export const searchQuery = derived(searchText, (value) =>
  value.trim().toLowerCase(),
);
export const category = derived(trackStore, (state) => state.selectedCategory);
const library = derived(
  [tracksStore, selectedArtistStore, category],
  ([tracks, selectedArtist, selectedCategory]) => ({
    tracks,
    indexes: selectedTrackIndexes({ tracks, selectedArtist, selectedCategory }),
  }),
);
export const libraryIndexes = derived(library, ({ indexes }) => indexes);
let previous: {
  query: string;
  alternate: string;
  tracks: Track[];
  indexes: readonly number[];
  results: Set<number>;
} | null = null;

export const matches = derived(
  [library, searchQuery],
  ([{ tracks, indexes }, query]) => {
    if (!query) {
      previous = null;
      return null;
    }
    const last = previous;
    const { match, alternate, terms } = trackMatcher(query);
    const refining =
      last?.indexes === indexes &&
      [...terms].every(
        (term) => term.includes(last.query) || term.includes(last.alternate),
      );
    const reuse =
      last?.query === query && last.indexes.length === last.tracks.length;
    const results = new Set<number>();
    for (const index of refining ? last.results : indexes) {
      const matched =
        reuse && last.tracks[index] === tracks[index]
          ? last.results.has(index)
          : match(tracks[index]);
      if (matched) results.add(index);
    }
    previous = { query, alternate, tracks, indexes, results };
    return results;
  },
);

export function focusResult(
  direction: 1 | -1 = 1,
  target?: EventTarget | null,
) {
  const visible = "[data-track-row]:not([hidden])";
  const current = target instanceof Element ? target.closest(visible) : null;
  let row: Element | null;
  if (current) {
    const sibling =
      direction === 1 ? "nextElementSibling" : "previousElementSibling";
    row = current[sibling];
    while (row && !row.matches(visible)) row = row[sibling];
    if (!row && direction === -1) return false;
  } else if (direction === 1) {
    row = document.querySelector(visible);
  } else {
    const rows = document.querySelectorAll(visible);
    row = rows.item(rows.length - 1);
  }
  row
    ?.querySelector<HTMLButtonElement>("[data-track-play]")
    ?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: "nearest" });
  return true;
}
