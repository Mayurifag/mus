import type { TrackState } from "$lib/stores/trackStore";
import type { Track } from "$lib/types";
import { artistNames } from "$lib/artistAliases";
import { trackCategoryNames } from "$lib/utils/categoryMarkers";

const indexesByLibrary = new WeakMap<readonly Track[], Map<string, number>>();

export function trackIndex(
  tracks: readonly Track[],
  id: string | null,
): number {
  if (id === null) return -1;
  let indexes = indexesByLibrary.get(tracks);
  if (!indexes) {
    indexes = new Map();
    for (const [index, track] of tracks.entries()) indexes.set(track.id, index);
    indexesByLibrary.set(tracks, indexes);
  }
  return indexes.get(id) ?? -1;
}

type Library = Pick<
  TrackState,
  "tracks" | "selectedArtist" | "selectedCategory"
>;
const selectedByLibrary = new WeakMap<
  Track[],
  { artist: string | null; category: string | null; indexes: readonly number[] }
>();

export function selectedTrackIndexes({
  tracks,
  selectedArtist,
  selectedCategory,
}: Library): readonly number[] {
  const cached = selectedByLibrary.get(tracks);
  if (cached?.artist === selectedArtist && cached.category === selectedCategory)
    return cached.indexes;

  const indexes: number[] = [];
  for (const [index, track] of tracks.entries()) {
    if (selectedArtist && !artistNames(track.artist).has(selectedArtist))
      continue;
    if (
      selectedCategory &&
      !trackCategoryNames(track).includes(selectedCategory)
    )
      continue;
    indexes.push(index);
  }
  selectedByLibrary.set(tracks, {
    artist: selectedArtist,
    category: selectedCategory,
    indexes,
  });
  return indexes;
}
