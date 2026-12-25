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

export function withUpdatedTrack(
  tracks: Track[],
  previousId: string,
  track: Track,
): Track[] {
  const index = trackIndex(tracks, previousId);
  if (index === -1) return tracks;
  const updated = tracks.with(index, track);
  if (previousId !== track.id) {
    const duplicate = trackIndex(tracks, track.id);
    if (duplicate !== -1) updated.splice(duplicate, 1);
    return updated;
  }
  const indexes = indexesByLibrary.get(tracks);
  if (indexes) indexesByLibrary.set(updated, indexes);
  return updated;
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
    if (selectedArtist && !artistNames(track).includes(selectedArtist))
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
