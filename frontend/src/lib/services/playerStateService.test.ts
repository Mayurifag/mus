import { afterEach, describe, expect, it, vi } from "vitest";
import { get, writable } from "svelte/store";
import { trackStore } from "$lib/stores/trackStore";
import type { AudioService } from "$lib/services/AudioService";
import type { Track } from "$lib/types";
import { restorePlayerState, savePlayerState } from "./playerStateService";

const mocks = vi.hoisted(() => ({
  sendPlayerStateBeacon: vi.fn(),
}));

vi.mock("$lib/services/playerClient", () => ({
  sendPlayerStateBeacon: mocks.sendPlayerStateBeacon,
}));

function track(id: string): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: "Artist",
    duration: 120,
    filename: `track-${id}.mp3`,
    updated_at: Number(id),
    has_cover: false,
    cover_small_url: null,
    cover_original_url: null,
    opus_url: `/api/v1/tracks/${id}/opus-96k-v1.opus`,
    tags: [],
  };
}

describe("playerStateService", () => {
  afterEach(() => {
    trackStore.reset();
    vi.resetAllMocks();
  });

  it("restores the saved track and position without starting playback", () => {
    const tracks = [track("1"), track("2")];
    trackStore.setTracks(tracks);
    const audioService = {
      initializeState: vi.fn(),
      updateAudioSource: vi.fn(),
    } as unknown as AudioService;

    const restoredId = restorePlayerState(audioService, tracks, {
      current_track_id: "2",
      progress_seconds: 45.5,
      volume_level: 0.7,
      is_muted: true,
      is_playing: true,
      is_shuffle: true,
      is_repeat: true,
    });

    expect(restoredId).toBe("2");
    expect(audioService.initializeState).toHaveBeenCalledWith(0.7, true, true);
    expect(audioService.updateAudioSource).toHaveBeenCalledWith(
      tracks[1],
      false,
      45.5,
    );
    expect(get(trackStore).currentTrack?.id).toBe("2");
    expect(get(trackStore).is_shuffle).toBe(true);
  });

  it("saves one global player state payload for the current track", () => {
    const currentTrack = track("2");
    const audioService = {
      currentTimeStore: writable(12.25),
      volumeStore: writable(0.4),
      isMutedStore: writable(false),
      isPlayingStore: writable(true),
      isRepeatStore: writable(true),
    } as unknown as AudioService;

    savePlayerState(audioService, currentTrack, true);

    expect(mocks.sendPlayerStateBeacon).toHaveBeenCalledWith({
      current_track_id: "2",
      progress_seconds: 12.25,
      volume_level: 0.4,
      is_muted: false,
      is_playing: true,
      is_shuffle: true,
      is_repeat: true,
    });
  });
});
