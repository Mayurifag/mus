import { describe, expect, it, vi } from "vitest";
import type { Track } from "$lib/types";
import type { TrackState } from "$lib/stores/trackStore";
import {
  getNextTrackForPreload,
  StreamPreloadService,
} from "./streamPreloadService";

function track(id: string, artist = "Artist"): Track {
  return {
    id,
    title: `Track ${id}`,
    artist,
    duration: 120,
    filename: `track-${id}.mp3`,
    updated_at: Number(id),
    has_cover: false,
    cover_small_url: null,
    cover_original_url: null,
    opus_url: `https://music.example/api/v1/tracks/${id}/opus-96k-v1.opus`,
    tags: [],
  };
}

describe("streamPreloadService", () => {
  it("preloads the first 96 KiB of the next Opus stream", async () => {
    const response = new Response(new Uint8Array(96 * 1024), { status: 206 });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    const service = new StreamPreloadService(fetchFn);
    const next = track("2");

    try {
      service.update(track("1"), next, true);
      await vi.waitFor(() => {
        expect(fetchFn).toHaveBeenCalledExactlyOnceWith(next.opus_url, {
          headers: { Range: "bytes=0-98303" },
          signal: expect.any(AbortSignal),
        });
        expect(response.bodyUsed).toBe(true);
      });
    } finally {
      service.destroy();
    }
  });

  it("cancels an unbounded Opus response when the server ignores Range", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue({
      status: 200,
      ok: true,
      body: { cancel },
    } as unknown as Response);
    const service = new StreamPreloadService(fetchFn);

    try {
      service.update(track("1"), track("2"), true);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      expect(fetchFn).toHaveBeenCalledOnce();
    } finally {
      service.destroy();
    }
  });

  it("does not preload the current track as its own next track", async () => {
    const fetchFn = vi.fn(async () => new Response("", { status: 200 }));
    const service = new StreamPreloadService(fetchFn);
    const current = track("1");

    service.update(current, current, true);

    expect(fetchFn).not.toHaveBeenCalled();
    service.destroy();
  });

  it("keeps the preload for a promoted track and cancels it when skipped", () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(null));
    const service = new StreamPreloadService(fetchFn);
    const [a, b, c] = ["1", "2", "3"].map((id) => track(id));
    try {
      service.update(a, b, true);
      const signal = fetchFn.mock.calls[0][1]?.signal;
      service.update(a, b, false);
      expect(signal?.aborted).toBe(false);
      service.update(b, c, true);
      expect(signal?.aborted).toBe(false);
      service.update(a, c, true);
      expect(signal?.aborted).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(2);
    } finally {
      service.destroy();
    }
  });

  it("derives deterministic next track for preload", () => {
    const tracks = [track("1"), track("2", "Other"), track("3")];
    const baseState: TrackState = {
      tracks,
      tracksLoading: false,
      queueIds: [],
      queueBackIds: [],
      searchShuffle: null,
      currentTrackId: tracks[0].id,
      playHistoryIds: [tracks[0].id],
      historyPosition: 0,
      is_shuffle: false,
      selectedArtist: null,
      selectedCategory: null,
      playRequestId: 0,
    };

    expect(getNextTrackForPreload(baseState)).toBe(tracks[1]);
    expect(
      getNextTrackForPreload({ ...baseState, currentTrackId: tracks[2].id }),
    ).toBe(tracks[0]);
    expect(
      getNextTrackForPreload({ ...baseState, selectedArtist: "Artist" }),
    ).toBe(tracks[2]);
    expect(
      getNextTrackForPreload({
        ...baseState,
        is_shuffle: true,
        playHistoryIds: [tracks[0].id, tracks[2].id],
      }),
    ).toBe(tracks[2]);
    expect(
      getNextTrackForPreload({ ...baseState, is_shuffle: true }),
    ).toBeNull();
    tracks[0].tags = tracks[2].tags = [
      { name: "cover", display_name: "Cover" },
    ];
    expect(
      getNextTrackForPreload({ ...baseState, selectedCategory: "cover" }),
    ).toBe(tracks[2]);
    expect(
      getNextTrackForPreload({
        ...baseState,
        selectedCategory: "cover",
        is_shuffle: true,
        playHistoryIds: tracks.map((track) => track.id),
      }),
    ).toBe(tracks[2]);
  });
});
