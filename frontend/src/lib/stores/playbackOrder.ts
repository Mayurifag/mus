import type { TrackState } from "./trackStore";
import { selectedTrackIndexes, trackIndex } from "./trackNavigation";

export function shuffledIds(
  tracks: TrackState["tracks"],
  indexes: Iterable<number>,
) {
  const order = Array.from(indexes, (index) => tracks[index].id);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

function orderedTrackId(state: TrackState, direction: 1 | -1) {
  const origin = state.queueBackIds[0] ?? state.currentTrackId;
  const order = state.searchShuffle?.ids;
  const indexes =
    !order && (state.selectedArtist || state.selectedCategory)
      ? selectedTrackIndexes(state)
      : null;
  const length = order?.length ?? indexes?.length ?? state.tracks.length;
  if (!length) return null;
  const index = trackIndex(state.tracks, origin);
  const position = order
    ? order.indexOf(origin ?? "")
    : (indexes?.indexOf(index) ?? index);
  const start = position === -1 && direction === -1 ? 0 : position;
  const at = (offset: number) => {
    const i = (start + offset + length) % length;
    return order ? order[i] : state.tracks[indexes ? indexes[i] : i].id;
  };
  const next = at(direction);
  return state.queueBackIds.length &&
    next === state.currentTrackId &&
    length > 1
    ? at(2 * direction)
    : next;
}

function historyStep(state: TrackState, direction: 1 | -1) {
  const indexes =
    state.selectedArtist || state.selectedCategory
      ? selectedTrackIndexes(state)
      : null;
  for (
    let position = state.historyPosition + direction;
    position >= 0 && position < state.playHistoryIds.length;
    position += direction
  ) {
    const id = state.playHistoryIds[position];
    if (!indexes || indexes.includes(trackIndex(state.tracks, id))) {
      return { currentTrackId: id, historyPosition: position };
    }
  }
}

function extendHistory(
  state: TrackState,
  direction: 1 | -1,
): Partial<TrackState> {
  const indexes = selectedTrackIndexes(state);
  if (!indexes.length) return {};
  const current = trackIndex(state.tracks, state.currentTrackId);
  const filtered = state.selectedArtist || state.selectedCategory;
  const position = filtered ? indexes.indexOf(current) : current;
  let next = position > 0 ? position - 1 : indexes.length - 1;
  if (direction === 1) {
    const available = indexes.length - Number(position !== -1);
    if (!available) return {};
    next = Math.floor(Math.random() * available);
    if (position !== -1 && next >= position) next++;
  }
  const id = state.tracks[indexes[next]].id;
  let history = state.playHistoryIds;
  if (filtered) {
    const inScope = new Set(indexes);
    history = history.filter((entry) =>
      inScope.has(trackIndex(state.tracks, entry)),
    );
  }
  return {
    currentTrackId: id,
    playHistoryIds: direction === 1 ? [...history, id] : [id, ...history],
    historyPosition: direction === 1 ? history.length : 0,
  };
}

export function upcomingTrackId(state: TrackState) {
  if (state.queueIds.length) return state.queueIds[0];
  if (state.is_shuffle && !state.searchShuffle)
    return historyStep(state, 1)?.currentTrackId ?? null;
  return orderedTrackId(state, 1);
}

export function playbackStep(
  state: TrackState,
  direction: 1 | -1,
): Partial<TrackState> {
  const {
    currentTrackId,
    queueIds,
    queueBackIds,
    playHistoryIds,
    historyPosition,
  } = state;
  const shuffle = state.is_shuffle && !state.searchShuffle;
  if (direction === 1 && queueIds.length) {
    const [id, ...remaining] = queueIds;
    const next = { currentTrackId: id, queueIds: remaining };
    if (shuffle) {
      const history = [...playHistoryIds];
      history.splice(historyPosition + 1, 0, id);
      return {
        ...next,
        playHistoryIds: history,
        historyPosition: historyPosition + 1,
      };
    }
    return {
      ...next,
      queueBackIds: currentTrackId ? [...queueBackIds, currentTrackId] : [],
    };
  }
  if (direction === -1 && queueBackIds.length && currentTrackId) {
    return {
      currentTrackId: queueBackIds[queueBackIds.length - 1],
      queueBackIds: queueBackIds.slice(0, -1),
      queueIds: [currentTrackId, ...queueIds],
    };
  }
  if (!shuffle) {
    const id = orderedTrackId(state, direction);
    return id ? { currentTrackId: id, queueBackIds: [] } : {};
  }
  return historyStep(state, direction) ?? extendHistory(state, direction);
}
