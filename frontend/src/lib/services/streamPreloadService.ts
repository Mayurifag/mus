import type { Track } from "$lib/types";
import type { TrackState } from "$lib/stores/trackStore";
import { trackIndex } from "$lib/stores/trackNavigation";
import { upcomingTrackId } from "$lib/stores/playbackOrder";

const OPUS_PRELOAD_BYTES = 96 * 1024;

export function getNextTrackForPreload(state: TrackState): Track | null {
  if (state.tracks.length === 0 || state.currentTrackId === null) {
    return null;
  }

  return state.tracks[trackIndex(state.tracks, upcomingTrackId(state))] ?? null;
}

export class StreamPreloadService {
  private readonly preloads = new Map<string, AbortController>();

  constructor(
    private readonly fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  update(
    currentTrack: Track | null,
    nextTrack: Track | null,
    isPlaying: boolean,
  ): void {
    const nextKey =
      nextTrack && nextTrack.id !== currentTrack?.id
        ? nextTrack.opus_url
        : null;
    const currentKey = currentTrack?.opus_url;
    for (const [url, controller] of this.preloads) {
      if (url !== currentKey && url !== nextKey) {
        controller.abort();
        this.preloads.delete(url);
      }
    }
    if (isPlaying && nextTrack && nextKey && !this.preloads.has(nextKey)) {
      const controller = new AbortController();
      this.preloads.set(nextKey, controller);
      void this.preloadTrack(nextTrack, controller.signal).catch(
        this.ignoreAbort,
      );
    }
  }

  destroy(): void {
    for (const controller of this.preloads.values()) controller.abort();
    this.preloads.clear();
  }

  private async preloadTrack(track: Track, signal: AbortSignal): Promise<void> {
    const response = await this.fetchFn(track.opus_url, {
      headers: {
        Range: `bytes=0-${OPUS_PRELOAD_BYTES - 1}`,
      },
      signal,
    });
    if (response.status === 206) {
      await response.arrayBuffer();
    } else {
      await response.body?.cancel();
    }
  }

  private ignoreAbort(error: unknown): void {
    if (error instanceof DOMException && error.name === "AbortError") return;
    console.error("Stream preload failed", error);
  }
}
