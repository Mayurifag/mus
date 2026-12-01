import { trackStore } from "$lib/stores/trackStore";
import { sendPlayerStateBeacon } from "$lib/services/playerClient";
import type { AudioService } from "$lib/services/AudioService";
import type { PlayerState, Track } from "$lib/types";
import { get } from "svelte/store";

export function restorePlayerState(
  audioService: AudioService,
  tracks: Track[],
  playerState: PlayerState,
): string | null {
  const {
    current_track_id,
    progress_seconds,
    volume_level,
    is_muted,
    is_shuffle,
    is_repeat,
  } = playerState;

  audioService.initializeState(volume_level, is_muted, is_repeat);
  trackStore.setShuffle(is_shuffle);

  if (current_track_id !== null) {
    const trackIndex = tracks.findIndex(
      (track: Track) => track.id === current_track_id,
    );
    if (trackIndex >= 0) {
      trackStore.setCurrentTrackIndex(trackIndex);
      audioService.updateAudioSource(
        tracks[trackIndex],
        false,
        progress_seconds,
      );
      return current_track_id;
    }
  } else if (tracks.length > 0) {
    trackStore.setCurrentTrackIndex(0);
    audioService.updateAudioSource(tracks[0], false);
    return tracks[0].id;
  }

  return null;
}

export function savePlayerState(
  audioService: AudioService,
  currentTrack: Track | null,
  isShuffle: boolean,
): void {
  if (!currentTrack) return;

  sendPlayerStateBeacon({
    current_track_id: currentTrack.id,
    progress_seconds: get(audioService.currentTimeStore),
    volume_level: get(audioService.volumeStore),
    is_muted: get(audioService.isMutedStore),
    is_playing: get(audioService.isPlayingStore),
    is_shuffle: isShuffle,
    is_repeat: get(audioService.isRepeatStore),
  });
}
