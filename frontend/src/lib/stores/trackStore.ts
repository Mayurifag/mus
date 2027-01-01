import { derived, writable } from "svelte/store";
import type { Track } from "$lib/types";
import { trackIndex, withUpdatedTrack } from "$lib/stores/trackNavigation";
import { playbackStep, shuffledIds, upcomingTrackId } from "./playbackOrder";
import { artistName, artistNames } from "$lib/artistAliases";
import { trackCategoryNames } from "$lib/utils/categoryMarkers";

export interface TrackState {
  // Replace the array when changing a track so cached navigation stays current.
  tracks: Track[];
  tracksLoading: boolean;
  currentTrackId: string | null;
  queueIds: string[];
  queueBackIds: string[];
  searchShuffle: { query: string; ids: string[] } | null;
  playHistoryIds: string[];
  historyPosition: number;
  is_shuffle: boolean;
  selectedArtist: string | null;
  selectedCategory: string | null;
  playRequestId: number;
}

interface TrackStoreState extends TrackState {
  readonly tracksEtag: string | null;
  readonly currentTrackIndex: number | null;
  readonly currentTrack: Track | null;
  readonly playHistory: Track[];
  readonly queue: Track[];
}

const initialState: TrackState = {
  tracks: [],
  tracksLoading: true,
  currentTrackId: null,
  queueIds: [],
  queueBackIds: [],
  searchShuffle: null,
  playHistoryIds: [],
  historyPosition: -1,
  is_shuffle: false,
  selectedArtist: null,
  selectedCategory: null,
  playRequestId: 0,
};

function reconcileOrder(
  state: TrackState,
  tracks: Track[],
  previousId?: string,
  newId?: string,
) {
  const reconcile = (ids: string[]) =>
    ids
      .map((id) => (id === previousId && newId ? newId : id))
      .filter((id) => trackIndex(tracks, id) !== -1);
  let ids = state.searchShuffle && reconcile(state.searchShuffle.ids);
  if (ids && newId && trackIndex(state.tracks, newId) !== -1)
    ids = [...new Set(ids)];
  return {
    queueIds: reconcile(state.queueIds),
    queueBackIds: reconcile(state.queueBackIds),
    searchShuffle:
      ids?.length && state.searchShuffle
        ? { ...state.searchShuffle, ids }
        : null,
  };
}

function selection(currentTrackId: string | null) {
  return {
    currentTrackId,
    searchShuffle: null,
    queueBackIds: [],
    playHistoryIds: currentTrackId ? [currentTrackId] : [],
    historyPosition: currentTrackId ? 0 : -1,
  };
}

function sameTrack(a: Track, b: Track) {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.filename === b.filename &&
    a.duration === b.duration &&
    a.updated_at === b.updated_at &&
    a.has_cover === b.has_cover &&
    a.cover_small_url === b.cover_small_url &&
    a.cover_original_url === b.cover_original_url &&
    a.cover_thumbhash === b.cover_thumbhash &&
    a.opus_url === b.opus_url &&
    a.tags.length === b.tags.length &&
    a.tags.every(
      (tag, i) =>
        tag.name === b.tags[i].name &&
        tag.display_name === b.tags[i].display_name,
    )
  );
}

function applySnapshot(state: TrackState, tracks: Track[]): TrackState {
  if (
    !state.tracksLoading &&
    state.currentTrackId &&
    tracks.length === state.tracks.length &&
    tracks.every((track, i) => sameTrack(track, state.tracks[i]))
  )
    return state;
  const library = state.tracks.length
    ? tracks.map((track) => {
        const previous = state.tracks[trackIndex(state.tracks, track.id)];
        return previous && sameTrack(previous, track) ? previous : track;
      })
    : tracks;
  return reconcileLibrary(
    state,
    library,
    state.currentTrackId ? null : (library[0]?.id ?? null),
  );
}

function reconcileLibrary(
  state: TrackState,
  tracks: Track[],
  fallback: string | null,
): TrackState {
  const order = reconcileOrder(state, tracks);
  const next = { ...state, ...order, tracks, tracksLoading: false };
  if (state.currentTrackId === null) return { ...next, ...selection(fallback) };

  let position = state.historyPosition;
  const history = state.playHistoryIds.filter((id, index) => {
    if (trackIndex(tracks, id) !== -1) return true;
    if (index < state.historyPosition) position--;
    return false;
  });
  if (trackIndex(tracks, state.currentTrackId) === -1) {
    if (state.is_shuffle && !state.searchShuffle && order.queueIds.length) {
      const before = {
        ...next,
        playHistoryIds: history,
        historyPosition: position - 1,
      };
      return { ...before, ...playbackStep(before, 1) };
    }
    if (order.queueBackIds.length && !order.queueIds.length) {
      next.currentTrackId = upcomingTrackId(next) ?? fallback;
      next.queueBackIds = [];
    } else {
      const results = state.searchShuffle?.ids;
      const current = results?.indexOf(state.currentTrackId) ?? -1;
      next.currentTrackId =
        order.queueIds.shift() ??
        results?.find(
          (id, i) => i > current && trackIndex(tracks, id) !== -1,
        ) ??
        order.searchShuffle?.ids[0] ??
        fallback;
    }
    if (!next.currentTrackId) return { ...next, ...selection(null) };
    position = history.indexOf(next.currentTrackId);
    if (position === -1) position = history.push(next.currentTrackId) - 1;
  }
  return {
    ...next,
    playHistoryIds: history,
    historyPosition: Math.min(position, history.length - 1),
  };
}

function replaceTrack(
  state: TrackState,
  track: Track,
  previousId: string,
): TrackState {
  const tracks = withUpdatedTrack(state.tracks, previousId, track);
  if (tracks === state.tracks) return state;
  if (previousId === track.id) return { ...state, tracks };
  return {
    ...state,
    tracks,
    ...reconcileOrder(state, tracks, previousId, track.id),
    currentTrackId:
      state.currentTrackId === previousId ? track.id : state.currentTrackId,
    playHistoryIds: state.playHistoryIds.map((id) =>
      id === previousId ? track.id : id,
    ),
  };
}

function createTrackStore() {
  const store = writable<TrackState>(initialState);
  const snapshotEtags = new WeakMap<Track[], string | null>();
  const { set, update } = store;
  const view = derived(store, (state): TrackStoreState => {
    const index = trackIndex(state.tracks, state.currentTrackId);
    const resolveTracks = (ids: string[]) =>
      ids
        .map((id) => state.tracks[trackIndex(state.tracks, id)])
        .filter((track): track is Track => !!track);
    return {
      ...state,
      tracksEtag: snapshotEtags.get(state.tracks) ?? null,
      currentTrackIndex: index === -1 ? null : index,
      currentTrack: state.tracks[index] ?? null,
      playHistory: resolveTracks(state.playHistoryIds),
      queue: resolveTracks(state.queueIds),
    };
  });
  function addTracks(batch: readonly Track[]) {
    update((state) => {
      const incoming = new Map(batch.map((track) => [track.id, track]));
      const added = [...incoming.values()].filter(
        (track) => trackIndex(state.tracks, track.id) === -1,
      );
      const existing =
        added.length === incoming.size
          ? state.tracks
          : state.tracks.map((track) => incoming.get(track.id) ?? track);
      return { ...state, tracks: added.reverse().concat(existing) };
    });
  }

  function navigate(direction: 1 | -1, play = false) {
    update((state) => {
      if (
        !state.currentTrackId &&
        !(direction === 1 && state.queueIds.length) &&
        !state.selectedArtist &&
        !state.selectedCategory
      )
        return state;
      const step = playbackStep(state, direction);
      if (!step.currentTrackId) return state;
      const advance =
        step.currentTrackId !== state.currentTrackId ||
        step.queueIds !== undefined ||
        step.historyPosition !== undefined;
      return {
        ...state,
        ...step,
        playRequestId:
          state.playRequestId +
          Number(advance && (play || !state.currentTrackId)),
      };
    });
  }

  return {
    subscribe: view.subscribe,
    setTracks: (tracks: Track[], etag: string | null = null) =>
      update((state) => {
        const next = applySnapshot(state, tracks);
        snapshotEtags.set(next.tracks, etag);
        return next;
      }),
    setCurrentTrackIndex: (index: number | null) =>
      update((state) => ({
        ...state,
        ...selection(index === null ? null : (state.tracks[index]?.id ?? null)),
      })),
    playTrack: (index: number) =>
      update((state) => {
        const track = state.tracks[index];
        if (!track || state.currentTrackId === track.id) return state;
        return {
          ...state,
          ...selection(track.id),
          searchShuffle: state.searchShuffle?.ids.includes(track.id)
            ? state.searchShuffle
            : null,
          playRequestId: state.playRequestId + 1,
        };
      }),
    enqueue: (id: string, placement: "next" | "last") =>
      update((state) => {
        if (trackIndex(state.tracks, id) === -1) return state;
        return {
          ...state,
          queueIds:
            placement === "next"
              ? [id, ...state.queueIds]
              : [...state.queueIds, id],
        };
      }),
    removeQueuedTrack: (position: number) =>
      update((state) => ({
        ...state,
        queueIds: state.queueIds.filter((_, index) => position !== index),
      })),
    clearQueue: () => update((state) => ({ ...state, queueIds: [] })),
    shuffleResults: (query: string, indexes: Iterable<number>) =>
      update((state) => {
        const ids = shuffledIds(state.tracks, indexes);
        if (!ids.length) return state;
        return {
          ...state,
          ...selection(ids[0]),
          searchShuffle: { query, ids },
          playRequestId: state.playRequestId + 1,
        };
      }),
    stopSearchShuffle: () =>
      update((state) => ({ ...state, ...selection(state.currentTrackId) })),
    playHistoryTrack: (position: number) =>
      update((state) => {
        const id = state.playHistoryIds[position];
        if (!state.is_shuffle || state.searchShuffle || id === undefined)
          return state;
        return {
          ...state,
          currentTrackId: id,
          historyPosition: position,
          playRequestId:
            state.playRequestId + Number(id !== state.currentTrackId),
        };
      }),
    nextTrack: (play = false) => navigate(1, play),
    previousTrack: (play = false) => navigate(-1, play),
    toggleShuffle: () =>
      update((state) => ({
        ...state,
        ...selection(state.currentTrackId),
        is_shuffle: !state.is_shuffle,
      })),
    setShuffle: (is_shuffle: boolean) =>
      update((state) =>
        state.is_shuffle === is_shuffle
          ? state
          : {
              ...state,
              ...selection(state.currentTrackId),
              is_shuffle,
            },
      ),
    setArtistFilter: (name: string) => {
      const artist = artistName(name);
      update((state) =>
        state.selectedArtist === artist
          ? state
          : {
              ...state,
              selectedArtist: artist,
              selectedCategory: null,
            },
      );
    },
    clearArtistFilter: () =>
      update((state) => ({ ...state, selectedArtist: null })),
    setCategoryFilter: (category: string) =>
      update((state) =>
        state.selectedCategory === category
          ? state
          : {
              ...state,
              selectedCategory: category,
              selectedArtist: null,
            },
      ),
    clearCategoryFilter: () =>
      update((state) => ({ ...state, selectedCategory: null })),
    addTrack: (track: Track) => addTracks([track]),
    addTracks,
    updateTrack: (track: Track, previousId = track.id) =>
      update((state) => replaceTrack(state, track, previousId)),
    deleteTrack: (trackId: string) =>
      update((state) => {
        const index = trackIndex(state.tracks, trackId);
        if (index === -1) return state;
        const tracks = state.tracks.toSpliced(index, 1);
        const fallback = state.currentTrackId
          ? (tracks[index] ?? tracks.at(-1))
          : null;
        return reconcileLibrary(state, tracks, fallback?.id ?? null);
      }),
    reset: () => set(initialState),
  };
}

export const trackStore = createTrackStore();

export const selectedArtistStore = derived(
  trackStore,
  ({ selectedArtist }) => selectedArtist,
);

let previousTracks: Track[] | undefined;
export const tracksStore = derived<typeof trackStore, Track[]>(
  trackStore,
  ({ tracks }, set) => {
    if (tracks !== previousTracks) {
      previousTracks = tracks;
      set(tracks);
    }
  },
);

function trackCounts(
  names: (track: Track) => readonly string[],
  unchanged: (a: Track, b: Track) => boolean,
) {
  let previous: Track[] | undefined;
  return derived<typeof tracksStore, Record<string, number>>(
    tracksStore,
    (tracks, set) => {
      const before = previous;
      previous = tracks;
      if (
        before?.length === tracks.length &&
        tracks.every(
          (track, i) => track === before[i] || unchanged(track, before[i]),
        )
      )
        return;
      const counts = new Map<string, number>();
      for (const track of tracks) {
        for (const name of names(track)) {
          counts.set(name, (counts.get(name) ?? 0) + 1);
        }
      }
      set(Object.fromEntries(counts));
    },
  );
}

export const artistCountsStore = trackCounts(
  artistNames,
  (a, b) => a.artist === b.artist,
);

export const categoryCountsStore = trackCounts(
  trackCategoryNames,
  (a, b) =>
    a.tags.length === b.tags.length &&
    a.tags.every((tag, i) => tag.name === b.tags[i].name),
);
