import type { Track, TimeRange } from "$lib/types";
import { get, writable } from "svelte/store";
import { trackStore } from "$lib/stores/trackStore";
import { formatArtistsForDisplay } from "$lib/utils/formatters";
import {
  clearMediaSession,
  setupMediaSessionHandlers,
  updateMediaSessionMetadata,
  updateMediaSessionPlaybackState,
} from "$lib/services/mediaSessionService";
import { displayTrackTitle } from "$lib/utils/categoryMarkers";
import { toast } from "svelte-sonner";

export class AudioService {
  private audio: HTMLAudioElement;
  private isSeeking = false;
  private currentTrackId: string | null = null;
  private pendingSourceUrl: string | null = null;
  private hasRequestedLoad = false;
  private playAttempt: Promise<void> | null = null;
  private pendingInitialTime: number | null = null;
  private readonly initialTitle =
    typeof document === "undefined" ? "" : document.title;

  readonly volumeStore = writable(1.0);
  readonly isMutedStore = writable(false);
  readonly isPlayingStore = writable(false);
  readonly currentTimeStore = writable(0);
  readonly durationStore = writable(0);
  readonly isRepeatStore = writable(false);
  readonly currentBufferedRangesStore = writable<TimeRange[]>([]);

  constructor(audio: HTMLAudioElement) {
    this.audio = audio;

    this.setupEventListeners();
  }

  private setupEventListeners(): void {
    this.audio.controls = true;
    this.audio.addEventListener("loadedmetadata", this.handleLoadedMetadata);
    this.audio.addEventListener("timeupdate", this.handleTimeUpdate);
    this.audio.addEventListener("ended", this.handleEnded);
    this.audio.addEventListener("error", this.handleError);
    this.audio.addEventListener("play", this.handlePlay);
    this.audio.addEventListener("pause", this.handlePause);
    this.audio.addEventListener("playing", this.setupActionHandlers);
    this.audio.addEventListener("progress", this.handleBufferChange);
    this.audio.addEventListener("suspend", this.handleBufferChange);
  }

  private handlePlay = (): void => {
    if (
      this.currentTrackId === null ||
      this.audio.paused ||
      get(this.isPlayingStore)
    )
      return;
    this.isPlayingStore.set(true);
    updateMediaSessionPlaybackState(true);
  };

  private handlePause = (): void => {
    if (!this.audio.paused || !get(this.isPlayingStore)) return;
    this.isPlayingStore.set(false);
    if (this.currentTrackId !== null) updateMediaSessionPlaybackState(false);
  };

  private handleLoadedMetadata = (): void => {
    if (this.currentTrackId === null) return;
    if (this.pendingInitialTime !== null) {
      const time = this.pendingInitialTime;
      this.pendingInitialTime = null;
      this.setTime(time);
    }
    if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
      this.durationStore.set(this.audio.duration);
    }
  };

  private handleTimeUpdate = (): void => {
    if (this.currentTrackId === null || this.isSeeking) return;

    if (!Number.isNaN(this.audio.currentTime)) {
      this.currentTimeStore.set(this.audio.currentTime);
    }
  };

  private handleEnded = (): void => {
    if (this.currentTrackId === null) return;
    if (get(this.isRepeatStore)) {
      this.audio.currentTime = 0;
      this.play();
    } else {
      trackStore.nextTrack(true);
    }
  };

  private handleError = (): void => {
    console.error("Audio playback error occurred");
    this.pendingInitialTime ??= this.audio.currentTime;
    this.pause();
  };

  private handleBufferChange = (): void => {
    this.updateBufferedRanges();
  };

  private convertTimeRangesToArray(timeRanges: TimeRanges): TimeRange[] {
    const ranges: TimeRange[] = [];
    for (let i = 0; i < timeRanges.length; i++) {
      ranges.push({
        start: timeRanges.start(i),
        end: timeRanges.end(i),
      });
    }
    return ranges;
  }

  private updateBufferedRanges(): void {
    if (this.currentTrackId === null) return;
    if (this.audio.buffered) {
      const ranges = this.convertTimeRangesToArray(this.audio.buffered);
      this.currentBufferedRangesStore.set(ranges);
    }
  }

  private loadSource(): boolean {
    if (this.hasRequestedLoad && !this.audio.error) return true;
    this.playAttempt = null;
    if (this.pendingSourceUrl === null) return false;
    this.hasRequestedLoad = true;
    this.audio.src = this.pendingSourceUrl;
    this.audio.load();
    return true;
  }

  private resetMedia(): void {
    this.playAttempt = null;
    this.audio.removeAttribute("src");
    this.audio.load();
  }

  private handlePlayError(error: DOMException): void {
    if (error.name === "AbortError") return;

    if (error.name === "NotAllowedError") {
      toast.info("Tap play to resume");
    } else {
      console.error("Error playing audio:", error);
    }
    this.pause();
  }

  updateAudioSource(
    track: Track | null,
    isPlaying: boolean,
    initialTime = 0,
  ): void {
    if (!track) {
      this.clearSource();
      return;
    }

    if (typeof document !== "undefined") {
      document.title = `${formatArtistsForDisplay(track.artist)} - ${displayTrackTitle(track)}`;
    }
    updateMediaSessionMetadata(track);

    const shouldUpdateSource = this.currentTrackId !== track.id;
    this.currentTrackId = track.id;
    if (shouldUpdateSource) {
      if (this.hasRequestedLoad) this.resetMedia();
      this.isSeeking = false;
      this.hasRequestedLoad = false;
      this.pendingSourceUrl = track.opus_url;
      this.pendingInitialTime = initialTime;
      this.currentTimeStore.set(initialTime);
      this.durationStore.set(track.duration);
      this.currentBufferedRangesStore.set([]);

      if (isPlaying) this.play();
    } else if (initialTime > 0) {
      this.setTime(initialTime);
    }
  }

  play(): void {
    if (this.currentTrackId !== null && this.loadSource()) {
      const attempt = this.audio.play();
      this.playAttempt = attempt;
      this.handlePlay();
      void attempt.then(
        () => {
          if (this.playAttempt === attempt) this.playAttempt = null;
        },
        (error) => {
          if (this.playAttempt !== attempt) return;
          this.handlePlayError(error);
          if (this.playAttempt === attempt) this.playAttempt = null;
        },
      );
    }
  }

  pause(): void {
    this.playAttempt = null;
    this.audio.pause();
    this.handlePause();
  }

  setVolume(volume: number): void {
    const newVolume = Math.max(0, Math.min(1, volume));
    this.volumeStore.set(newVolume);
    this.audio.volume = get(this.isMutedStore) ? 0 : newVolume;
  }

  toggleMute(): void {
    this.isMutedStore.update((muted) => {
      const newMuted = !muted;
      this.audio.volume = newMuted ? 0 : get(this.volumeStore);
      return newMuted;
    });
  }

  setTime(time: number): void {
    if (this.pendingInitialTime !== null) this.pendingInitialTime = time;
    this.currentTimeStore.set(time);
    this.loadSource();
    this.audio.currentTime = time;
  }

  startSeeking(): void {
    this.isSeeking = true;
  }

  seek(time: number): void {
    if (this.isSeeking) this.currentTimeStore.set(time);
  }

  endSeeking(time: number): void {
    this.isSeeking = false;
    this.setTime(time);
  }

  toggleRepeat(): void {
    this.isRepeatStore.update((current) => !current);
  }

  initializeState(volume: number, isMuted: boolean, isRepeat: boolean): void {
    this.volumeStore.set(volume);
    this.isMutedStore.set(isMuted);
    this.audio.volume = isMuted ? 0 : volume;
    this.isRepeatStore.set(isRepeat);
  }

  private setupActionHandlers = (): void => {
    if (this.currentTrackId === null) return;
    setupMediaSessionHandlers({
      play: () => this.play(),
      pause: () => this.pause(),
      nextTrack: () => trackStore.nextTrack(get(this.isPlayingStore)),
      previousTrack: () => trackStore.previousTrack(get(this.isPlayingStore)),
      seekTo: (time) => this.setTime(time),
    });
  };

  private clearSource(): void {
    this.currentTrackId = null;
    this.pendingSourceUrl = null;
    this.pendingInitialTime = null;
    this.hasRequestedLoad = false;
    this.isSeeking = false;
    this.pause();
    this.resetMedia();
    this.isPlayingStore.set(false);
    this.currentTimeStore.set(0);
    this.durationStore.set(0);
    this.currentBufferedRangesStore.set([]);
    clearMediaSession();
    if (typeof document !== "undefined") document.title = this.initialTitle;
  }

  destroy(): void {
    this.clearSource();
    this.audio.controls = false;
    this.audio.removeEventListener("loadedmetadata", this.handleLoadedMetadata);
    this.audio.removeEventListener("timeupdate", this.handleTimeUpdate);
    this.audio.removeEventListener("ended", this.handleEnded);
    this.audio.removeEventListener("error", this.handleError);
    this.audio.removeEventListener("play", this.handlePlay);
    this.audio.removeEventListener("pause", this.handlePause);
    this.audio.removeEventListener("playing", this.setupActionHandlers);
    this.audio.removeEventListener("progress", this.handleBufferChange);
    this.audio.removeEventListener("suspend", this.handleBufferChange);
  }
}
