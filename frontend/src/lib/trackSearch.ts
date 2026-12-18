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
  return (track: Track) => {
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
  };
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
export const matches = derived(
  [library, searchQuery],
  ([{ tracks, indexes }, query]) => {
    if (!query) return null;
    const match = trackMatcher(query);
    return new Set(indexes.filter((index) => match(tracks[index])));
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
