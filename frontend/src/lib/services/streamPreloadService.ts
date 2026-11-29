import type { Track } from "$lib/types";
import type { TrackState } from "$lib/stores/trackStore";
import { selectedTrackIndexes } from "$lib/stores/filteredTrackNavigation";
import { trackIndex } from "$lib/stores/trackNavigation";

const OPUS_PRELOAD_BYTES = 96 * 1024;

export function getNextTrackForPreload(state: TrackState): Track | null {
  if (state.tracks.length === 0 || state.currentTrackId === null) {
    return null;
  }

  const { tracks, currentTrackId, playHistoryIds, historyPosition } = state;
  const filtered = state.selectedArtist || state.selectedCategory;
  if (state.is_shuffle) {
    if (historyPosition + 1 >= playHistoryIds.length) return null;
    const indexes = filtered ? new Set(selectedTrackIndexes(state)) : null;
    for (let i = historyPosition + 1; i < playHistoryIds.length; i++) {
      const index = trackIndex(tracks, playHistoryIds[i]);
      if (index !== -1 && (!indexes || indexes.has(index)))
        return tracks[index];
    }
    return null;
  }
  const current = trackIndex(tracks, currentTrackId);
  if (!filtered) return tracks[(current + 1) % tracks.length];
  const indexes = selectedTrackIndexes(state);
  if (indexes.length === 0) return null;
  return tracks[indexes[(indexes.indexOf(current) + 1) % indexes.length]];
}

export class StreamPreloadService {
  private readonly preloads = new Map<string, AbortController>();

  constructor(
    private readonly supportsOpus: boolean,
    private readonly fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  update(
    currentTrack: Track | null,
    nextTrack: Track | null,
    isPlaying: boolean,
  ): void {
    const nextKey =
      nextTrack && nextTrack.id !== currentTrack?.id
        ? this.preloadUrl(nextTrack)
        : null;
    const currentKey = currentTrack && this.preloadUrl(currentTrack);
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
    if (this.supportsOpus && track.opus_url) {
      const response = await this.fetchFn(track.opus_url, {
        headers: {
          Range: `bytes=0-${OPUS_PRELOAD_BYTES - 1}`,
        },
        signal,
      });
      if (response.status === 206) {
        await response.arrayBuffer();
        return;
      }
      await response.body?.cancel();
      if (response.ok) return;
    }

    const playlistResponse = await this.fetchFn(track.hls_url, { signal });
    if (!playlistResponse.ok) return;

    const mediaUrls = firstHlsMediaUrls(
      playlistResponse.url || track.hls_url,
      await playlistResponse.text(),
    );

    await Promise.all(
      mediaUrls.map(async (mediaUrl) => {
        const response = await this.fetchFn(mediaUrl, { signal });
        if (response.ok) await response.arrayBuffer();
      }),
    );
  }

  private preloadUrl(track: Track): string {
    return (this.supportsOpus && track.opus_url) || track.hls_url;
  }

  private ignoreAbort(error: unknown): void {
    if (error instanceof DOMException && error.name === "AbortError") return;
    console.error("Stream preload failed", error);
  }
}

export function firstHlsMediaUrls(
  playlistUrl: string,
  playlist: string,
): string[] {
  const resolvedPlaylistUrl = new URL(
    playlistUrl,
    globalThis.location?.href,
  ).toString();
  const lines = playlist.split("\n").map((value) => value.trim());
  const urls: string[] = [];
  const init = lines
    .find((value) => value.startsWith("#EXT-X-MAP:"))
    ?.match(/URI="([^"]+)"/)?.[1];
  if (init) {
    urls.push(new URL(init, resolvedPlaylistUrl).toString());
  }

  const segment = lines.find((value) => value !== "" && !value.startsWith("#"));
  if (segment) {
    urls.push(new URL(segment, resolvedPlaylistUrl).toString());
  }

  return urls;
}
