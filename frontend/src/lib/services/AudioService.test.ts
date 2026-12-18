import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { get } from "svelte/store";
import { AudioService } from "./AudioService";
import type { Track } from "$lib/types";
import { trackStore } from "$lib/stores/trackStore";

const OPUS_URL = "https://music.example/api/v1/tracks/1/opus-96k-v1.opus";

const mocks = vi.hoisted(() => ({
  toast: {
    info: vi.fn(),
  },
}));

vi.mock("svelte-sonner", () => ({
  toast: mocks.toast,
}));

// Mock the trackStore module
vi.mock("$lib/stores/trackStore", () => ({
  trackStore: {
    nextTrack: vi.fn(),
  },
}));

describe("AudioService", () => {
  const originalTitle = document.title;
  let audioService: AudioService;
  let mockAudio: HTMLAudioElement;

  const mockTrack: Track = {
    id: "1",
    title: "Test Track",
    artist: "Test Artist",
    duration: 180,
    filename: "test-track.mp3",
    has_cover: true,
    cover_small_url: "/api/v1/tracks/1/covers/small.webp",
    cover_original_url: "/api/v1/tracks/1/covers/original.webp",
    opus_url: OPUS_URL,
    tags: [],
    updated_at: 1640995200,
  };

  beforeEach(() => {
    document.title = "";

    // Create a mock audio element
    const mockBuffered = {
      length: 0,
      start: vi.fn(),
      end: vi.fn(),
    };

    const events = new EventTarget();
    mockAudio = {
      addEventListener: vi.fn(events.addEventListener.bind(events)),
      removeEventListener: vi.fn(events.removeEventListener.bind(events)),
      dispatchEvent: events.dispatchEvent.bind(events),
      play: vi.fn(() => {
        Object.defineProperty(mockAudio, "paused", { value: false });
        events.dispatchEvent(new Event("play"));
        return Promise.resolve();
      }),
      pause: vi.fn(() => {
        Object.defineProperty(mockAudio, "paused", { value: true });
        events.dispatchEvent(new Event("pause"));
      }),
      load: vi.fn(),
      removeAttribute: vi.fn(() => {
        mockAudio.src = "";
      }),
      src: "",
      paused: true,
      currentTime: 0,
      duration: 180,
      volume: 1,
      get buffered() {
        return mockBuffered;
      },
    } as unknown as HTMLAudioElement;

    audioService = new AudioService(mockAudio);

    // Reset mock calls
    vi.mocked(trackStore.nextTrack).mockClear();
    mocks.toast.info.mockClear();
  });

  afterEach(() => {
    audioService.destroy();
    document.title = originalTitle;
  });

  it("should set up event listeners on construction", () => {
    expect(mockAudio.addEventListener).toHaveBeenCalledWith(
      "loadedmetadata",
      expect.any(Function),
    );
    expect(mockAudio.addEventListener).toHaveBeenCalledWith(
      "timeupdate",
      expect.any(Function),
    );
    expect(mockAudio.addEventListener).toHaveBeenCalledWith(
      "ended",
      expect.any(Function),
    );
    expect(mockAudio.addEventListener).toHaveBeenCalledWith(
      "error",
      expect.any(Function),
    );

    expect(mockAudio.addEventListener).toHaveBeenCalledWith(
      "progress",
      expect.any(Function),
    );
    expect(mockAudio.addEventListener).toHaveBeenCalledWith(
      "suspend",
      expect.any(Function),
    );
  });

  it("should update audio source when track changes", () => {
    audioService.updateAudioSource(mockTrack, true);

    expect(mockAudio.src).toBe(OPUS_URL);
    expect(mockAudio.load).toHaveBeenCalledOnce();
    expect(mockAudio.play).toHaveBeenCalledOnce();
  });

  it("should not load a new source until playback or seek starts", () => {
    audioService.updateAudioSource(mockTrack, false);

    expect(mockAudio.src).toBe("");
    expect(mockAudio.load).not.toHaveBeenCalled();

    audioService.play();

    expect(mockAudio.src).toBe(OPUS_URL);
    expect(mockAudio.load).toHaveBeenCalledOnce();
    expect(mockAudio.play).toHaveBeenCalledOnce();
  });

  it("does not fall back to another format after an audio error", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      audioService.updateAudioSource(mockTrack, true);
      mockAudio.dispatchEvent(new Event("loadedmetadata"));
      mockAudio.currentTime = 32;
      Object.defineProperty(mockAudio, "error", {
        configurable: true,
        value: { code: 2 },
      });
      mockAudio.dispatchEvent(new Event("error"));

      expect(mockAudio.src).toBe(OPUS_URL);
      expect(mockAudio.pause).toHaveBeenCalledOnce();
      expect(get(audioService.isPlayingStore)).toBe(false);
      expect(log).toHaveBeenCalledWith("Audio playback error occurred");
      expect(mockAudio.load).toHaveBeenCalledOnce();
      audioService.play();
      expect(mockAudio.src).toBe(OPUS_URL);
      expect(mockAudio.load).toHaveBeenCalledTimes(2);
      Object.defineProperty(mockAudio, "error", { value: null });
      mockAudio.currentTime = 0;
      mockAudio.dispatchEvent(new Event("loadedmetadata"));
      expect(mockAudio.currentTime).toBe(32);
    } finally {
      log.mockRestore();
    }
  });

  it("does not fall back if Opus playback is unsupported", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(mockAudio.play).mockRejectedValueOnce(
      new DOMException("Unsupported", "NotSupportedError"),
    );
    try {
      audioService.updateAudioSource(mockTrack, true);
      await vi.waitFor(() => expect(mockAudio.pause).toHaveBeenCalledOnce());

      expect(mockAudio.src).toBe(OPUS_URL);
      expect(mockAudio.play).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("releases the source on destroy", () => {
    audioService.updateAudioSource(mockTrack, true);
    audioService.destroy();

    expect(mockAudio.src).toBe("");
  });

  it("should request playback when advancing after track end", () => {
    audioService.updateAudioSource(mockTrack, false);

    const addEventListenerMock =
      mockAudio.addEventListener as unknown as ReturnType<typeof vi.fn>;
    const endedHandler = addEventListenerMock.mock.calls.find(
      (call: unknown[]) => call[0] === "ended",
    )?.[1] as () => void;

    endedHandler();

    expect(trackStore.nextTrack).toHaveBeenCalledWith(true);
  });

  it("keeps a user seek made before metadata arrives instead of restoring the old start time", () => {
    audioService.updateAudioSource(mockTrack, false, 12);
    audioService.endSeeking(45);
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    expect(mockAudio.currentTime).toBe(45);
    expect(get(audioService.currentTimeStore)).toBe(45);
  });

  it("resets the media element if track is null", () => {
    audioService.updateAudioSource(null, true);

    expect(mockAudio.src).toBe("");
    expect(mockAudio.load).toHaveBeenCalledOnce();
  });

  it("clears an active source when the selection becomes null", () => {
    audioService.initializeState(0.7, true, true);
    audioService.updateAudioSource(mockTrack, true, 32);
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    Object.defineProperty(mockAudio, "buffered", {
      configurable: true,
      value: { length: 1, start: () => 0, end: () => 60 },
    });
    mockAudio.dispatchEvent(new Event("progress"));
    audioService.startSeeking();
    audioService.seek(45);
    expect(get(audioService.isPlayingStore)).toBe(true);
    expect(get(audioService.durationStore)).toBe(180);
    expect(get(audioService.currentBufferedRangesStore)).toHaveLength(1);

    audioService.updateAudioSource(null, false);

    expect(mockAudio.pause).toHaveBeenCalledOnce();
    expect(mockAudio.src).toBe("");
    expect(get(audioService.isPlayingStore)).toBe(false);
    expect(get(audioService.currentTimeStore)).toBe(0);
    expect(get(audioService.durationStore)).toBe(0);
    expect(get(audioService.currentBufferedRangesStore)).toEqual([]);
    expect(document.title).toBe("");
    expect(get(audioService.volumeStore)).toBe(0.7);
    expect(get(audioService.isMutedStore)).toBe(true);
    expect(get(audioService.isRepeatStore)).toBe(true);
    audioService.play();
    mockAudio.dispatchEvent(new Event("ended"));
    expect(mockAudio.play).toHaveBeenCalledOnce();
    expect(trackStore.nextTrack).not.toHaveBeenCalled();

    audioService.updateAudioSource(mockTrack, false);
    mockAudio.currentTime = 5;
    mockAudio.dispatchEvent(new Event("timeupdate"));
    expect(get(audioService.currentTimeStore)).toBe(5);
    audioService.play();
    expect(mockAudio.src).toBe(OPUS_URL);
  });

  it("does not load a cleared pending source when old metadata arrives", () => {
    audioService.updateAudioSource(mockTrack, false, 42);
    audioService.updateAudioSource(null, false);
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    mockAudio.currentTime = 42;
    mockAudio.dispatchEvent(new Event("timeupdate"));
    mockAudio.dispatchEvent(new Event("progress"));
    expect(get(audioService.currentTimeStore)).toBe(0);
    expect(get(audioService.durationStore)).toBe(0);
    expect(get(audioService.currentBufferedRangesStore)).toEqual([]);
  });

  it("replaces an interrupted seek when the selection changes before metadata loads", () => {
    audioService.updateAudioSource(mockTrack, true, 42);
    audioService.startSeeking();
    audioService.seek(60);
    audioService.updateAudioSource(
      {
        ...mockTrack,
        id: "2",
        opus_url: "/second.opus",
      },
      true,
      12,
    );
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    expect(mockAudio.currentTime).toBe(12);
    expect(mockAudio.src).toBe("/second.opus");
    mockAudio.currentTime = 13;
    mockAudio.dispatchEvent(new Event("timeupdate"));
    expect(get(audioService.currentTimeStore)).toBe(13);
  });

  it("reflects play immediately and ignores a delayed play event after pause", () => {
    vi.mocked(mockAudio.play).mockImplementationOnce(() => {
      Object.defineProperty(mockAudio, "paused", { value: false });
      return Promise.resolve();
    });
    audioService.updateAudioSource(mockTrack, false);
    audioService.play();
    expect(get(audioService.isPlayingStore)).toBe(true);
    audioService.pause();
    mockAudio.dispatchEvent(new Event("play"));
    expect(get(audioService.isPlayingStore)).toBe(false);
  });

  it("should pause audio", () => {
    audioService.pause();
    expect(mockAudio.pause).toHaveBeenCalled();
  });

  it("should set volume", () => {
    audioService.setVolume(0.5);
    expect(mockAudio.volume).toBe(0.5);

    audioService.setVolume(0.8);
    expect(mockAudio.volume).toBe(0.8);
  });

  it("should set time immediately", () => {
    mockAudio.currentTime = 0;

    audioService.setTime(10);
    expect(mockAudio.currentTime).toBe(10);

    audioService.setTime(20);
    expect(mockAudio.currentTime).toBe(20);
  });

  it("should handle seeking operations", () => {
    mockAudio.currentTime = 0;

    // Start seeking
    audioService.startSeeking();

    // Seek to a new time (should update store but not audio element)
    audioService.seek(15);
    expect(get(audioService.currentTimeStore)).toBe(15);
    expect(mockAudio.currentTime).toBe(0);

    // End seeking (should update audio element)
    audioService.endSeeking(30);
    expect(get(audioService.currentTimeStore)).toBe(30);
    expect(mockAudio.currentTime).toBe(30);
  });

  it("should ignore timeupdate events during seeking", () => {
    // Set initial time
    audioService.setTime(10);
    expect(get(audioService.currentTimeStore)).toBe(10);

    // Start seeking
    audioService.startSeeking();

    // Seek to a new time
    audioService.seek(20);
    expect(get(audioService.currentTimeStore)).toBe(20);

    // Simulate timeupdate event during seeking
    mockAudio.currentTime = 15;
    const addEventListenerMock =
      mockAudio.addEventListener as unknown as ReturnType<typeof vi.fn>;
    const timeUpdateHandler = addEventListenerMock.mock.calls.find(
      (call: unknown[]) => call[0] === "timeupdate",
    )?.[1] as () => void;

    timeUpdateHandler();

    // Current time should still be the seek value, not the audio element's time
    expect(get(audioService.currentTimeStore)).toBe(20);
  });

  it("should toggle repeat state", () => {
    expect(get(audioService.isRepeatStore)).toBe(false);
    audioService.toggleRepeat();
    expect(get(audioService.isRepeatStore)).toBe(true);
    audioService.toggleRepeat();
    expect(get(audioService.isRepeatStore)).toBe(false);
  });

  it("should initialize state with repeat", () => {
    audioService.initializeState(0.8, true, true);
    expect(get(audioService.volumeStore)).toBe(0.8);
    expect(get(audioService.isMutedStore)).toBe(true);
    expect(get(audioService.isRepeatStore)).toBe(true);
  });

  it("should clean up event listeners on destroy", () => {
    audioService.destroy();

    expect(mockAudio.removeEventListener).toHaveBeenCalledWith(
      "loadedmetadata",
      expect.any(Function),
    );
    expect(mockAudio.removeEventListener).toHaveBeenCalledWith(
      "timeupdate",
      expect.any(Function),
    );
    expect(mockAudio.removeEventListener).toHaveBeenCalledWith(
      "ended",
      expect.any(Function),
    );
    expect(mockAudio.removeEventListener).toHaveBeenCalledWith(
      "error",
      expect.any(Function),
    );

    expect(mockAudio.removeEventListener).toHaveBeenCalledWith(
      "progress",
      expect.any(Function),
    );
    expect(mockAudio.removeEventListener).toHaveBeenCalledWith(
      "suspend",
      expect.any(Function),
    );
  });

  it("repeats the current track without interrupting a newer selection", async () => {
    audioService.updateAudioSource(mockTrack, true);
    audioService.isRepeatStore.set(true);
    mockAudio.currentTime = 180;
    const replay = Promise.withResolvers<void>();
    vi.mocked(mockAudio.play).mockReturnValueOnce(replay.promise);

    mockAudio.dispatchEvent(new Event("ended"));

    expect(trackStore.nextTrack).not.toHaveBeenCalled();
    expect(mockAudio.currentTime).toBe(0);
    expect(mockAudio.play).toHaveBeenCalledTimes(2);
    audioService.updateAudioSource(
      { ...mockTrack, id: "2", opus_url: "/second.opus" },
      true,
    );
    replay.reject(new DOMException("Source changed", "AbortError"));
    await Promise.resolve();

    expect(get(audioService.isPlayingStore)).toBe(true);
  });

  it("should set document.title when updateAudioSource is called with new track", () => {
    audioService.updateAudioSource(mockTrack, true);

    expect(document.title).toBe("Test Artist - Test Track");
  });

  it("refreshes metadata for the same track without restarting its source", () => {
    audioService.updateAudioSource(mockTrack, true);
    audioService.setTime(25);
    audioService.updateAudioSource(
      { ...mockTrack, title: "Edited Track" },
      true,
    );

    expect(document.title).toBe("Test Artist - Edited Track");
    expect(get(audioService.currentTimeStore)).toBe(25);
    expect(mockAudio.play).toHaveBeenCalledOnce();
    expect(mockAudio.load).toHaveBeenCalledOnce();
    expect(mockAudio.src).toBe(OPUS_URL);
  });

  it("should format artists correctly in document.title with semicolon-separated artists", () => {
    const trackWithMultipleArtists: Track = {
      ...mockTrack,
      artist: "Artist One;Artist Two;Artist Three",
    };

    audioService.updateAudioSource(trackWithMultipleArtists, true);

    expect(document.title).toBe(
      "Artist One, Artist Two, Artist Three - Test Track",
    );
  });

  it("should auto-play when updateAudioSource is called with isPlaying=true", () => {
    audioService.updateAudioSource(mockTrack, true);

    expect(mockAudio.play).toHaveBeenCalled();
  });

  it("should show a resume prompt when autoplay is blocked", async () => {
    vi.mocked(mockAudio.play).mockRejectedValue(
      new DOMException("Autoplay blocked", "NotAllowedError"),
    );

    audioService.updateAudioSource(mockTrack, true);
    await Promise.resolve();

    expect(mocks.toast.info).toHaveBeenCalledWith("Tap play to resume");
    expect(mockAudio.pause).toHaveBeenCalled();
  });

  it("should not auto-play when updateAudioSource is called with isPlaying=false", () => {
    audioService.updateAudioSource(mockTrack, false);

    expect(mockAudio.play).not.toHaveBeenCalled();
    expect(mockAudio.load).not.toHaveBeenCalled();
  });

  it("should seek to initial time after metadata loads", () => {
    audioService.updateAudioSource(mockTrack, false, 42);

    mockAudio.dispatchEvent(new Event("loadedmetadata"));

    expect(mockAudio.currentTime).toBe(42);
    expect(mockAudio.src).toBe(OPUS_URL);
  });

  it("should reset new tracks to the beginning after metadata loads", () => {
    mockAudio.currentTime = 99;

    audioService.updateAudioSource(mockTrack, true);

    mockAudio.dispatchEvent(new Event("loadedmetadata"));

    expect(mockAudio.currentTime).toBe(0);
  });

  describe("buffered ranges", () => {
    beforeEach(() => {
      audioService.updateAudioSource(mockTrack, false);
    });
    function setMockBuffered(mockBufferedData: {
      length: number;
      start: (index: number) => number;
      end: (index: number) => number;
    }) {
      Object.defineProperty(mockAudio, "buffered", {
        value: mockBufferedData,
        configurable: true,
      });
    }

    it("publishes all buffered ranges on progress", () => {
      setMockBuffered({
        length: 2,
        start: (index: number) => (index === 0 ? 0 : 60),
        end: (index: number) => (index === 0 ? 30 : 120),
      });

      const addEventListenerMock =
        mockAudio.addEventListener as unknown as ReturnType<typeof vi.fn>;
      const progressHandler = addEventListenerMock.mock.calls.find(
        (call: unknown[]) => call[0] === "progress",
      )?.[1] as () => void;

      progressHandler();

      expect(get(audioService.currentBufferedRangesStore)).toEqual([
        { start: 0, end: 30 },
        { start: 60, end: 120 },
      ]);
    });

    it("should update buffered ranges on suspend event", () => {
      setMockBuffered({
        length: 1,
        start: () => 5,
        end: () => 25,
      });

      const addEventListenerMock =
        mockAudio.addEventListener as unknown as ReturnType<typeof vi.fn>;
      const suspendHandler = addEventListenerMock.mock.calls.find(
        (call: unknown[]) => call[0] === "suspend",
      )?.[1] as () => void;

      suspendHandler();

      expect(get(audioService.currentBufferedRangesStore)).toEqual([
        { start: 5, end: 25 },
      ]);
    });

    it("should reset buffered ranges when audio source changes", () => {
      setMockBuffered({
        length: 1,
        start: () => 10,
        end: () => 50,
      });

      const addEventListenerMock =
        mockAudio.addEventListener as unknown as ReturnType<typeof vi.fn>;
      const progressHandler = addEventListenerMock.mock.calls.find(
        (call: unknown[]) => call[0] === "progress",
      )?.[1] as () => void;

      progressHandler();
      expect(get(audioService.currentBufferedRangesStore)).toHaveLength(1);

      audioService.updateAudioSource({ ...mockTrack, id: "2" }, false);
      expect(get(audioService.currentBufferedRangesStore)).toEqual([]);
    });

    it("should handle empty buffered ranges", () => {
      setMockBuffered({
        length: 0,
        start: () => 0,
        end: () => 0,
      });

      const addEventListenerMock =
        mockAudio.addEventListener as unknown as ReturnType<typeof vi.fn>;
      const progressHandler = addEventListenerMock.mock.calls.find(
        (call: unknown[]) => call[0] === "progress",
      )?.[1] as () => void;

      progressHandler();

      expect(get(audioService.currentBufferedRangesStore)).toEqual([]);
    });
  });
});
