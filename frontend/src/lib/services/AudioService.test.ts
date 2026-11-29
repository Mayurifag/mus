import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { get } from "svelte/store";
import { AudioService } from "./AudioService";
import type { Track } from "$lib/types";
import { trackStore } from "$lib/stores/trackStore";

const HLS_URL = "https://music.example/api/v1/tracks/1/hls/index.m3u8";
const OPUS_URL = "https://music.example/api/v1/tracks/1/opus-96k-v1.opus";
const mockHls = vi.hoisted(() => ({
  isSupported: vi.fn(),
  instances: [] as Array<{
    loadSource: ReturnType<typeof vi.fn>;
    attachMedia: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  }>,
}));

const mocks = vi.hoisted(() => ({
  toast: {
    info: vi.fn(),
  },
}));

vi.mock("hls.js/light", () => {
  class MockHls {
    static Events = { ERROR: "hlsError" };
    static ErrorDetails = { FRAG_LOAD_ERROR: "fragLoadError" };
    static isSupported = mockHls.isSupported;
    loadSource = vi.fn();
    attachMedia = vi.fn();
    destroy = vi.fn();
    on = vi.fn();

    constructor() {
      mockHls.instances.push(this);
    }
  }

  return { default: MockHls };
});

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
    hls_url: HLS_URL,
    opus_url: OPUS_URL,
    updated_at: 1640995200,
  };

  beforeEach(() => {
    document.title = "";
    mockHls.isSupported.mockReset();
    mockHls.isSupported.mockReturnValue(true);
    mockHls.instances.length = 0;
    vi.stubGlobal("MediaSource", class {});
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = vi.fn().mockReturnValue("blob:track");
        static revokeObjectURL = vi.fn();
      },
    );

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
      canPlayType: vi.fn().mockReturnValue(""),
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
    vi.unstubAllGlobals();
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

  it("should update audio source when track changes", async () => {
    audioService.updateAudioSource(mockTrack, true);
    await vi.dynamicImportSettled();

    const hls = mockHls.instances[0];
    expect(hls.loadSource).toHaveBeenCalledWith(HLS_URL);
    expect(hls.attachMedia).toHaveBeenCalledWith({
      media: mockAudio,
      mediaSource: expect.any(MediaSource),
    });
    expect(mockAudio.load).not.toHaveBeenCalled();
  });

  it("should not load a new source until playback or seek starts", async () => {
    audioService.updateAudioSource(mockTrack, false);

    expect(mockAudio.src).toBe("");
    expect(mockAudio.load).not.toHaveBeenCalled();
    expect(mockHls.instances).toHaveLength(0);

    audioService.play();

    expect(mockAudio.src).toBe("blob:track");
    expect(mockAudio.play).toHaveBeenCalledOnce();
    expect(mockHls.instances).toHaveLength(0);
    await vi.dynamicImportSettled();
    expect(mockHls.instances[0].loadSource).toHaveBeenCalledWith(HLS_URL);
    expect(mockAudio.play).toHaveBeenCalledOnce();
  });

  it("uses native HLS without loading hls.js even when MSE is available", async () => {
    vi.mocked(mockAudio.canPlayType).mockImplementation((type) =>
      type === "application/vnd.apple.mpegurl" ? "maybe" : "",
    );

    audioService.updateAudioSource(mockTrack, true);

    expect(mockAudio.src).toBe(HLS_URL);
    expect(mockAudio.load).toHaveBeenCalledOnce();
    expect(mockAudio.play).toHaveBeenCalledOnce();
    await vi.dynamicImportSettled();
    expect(mockHls.isSupported).not.toHaveBeenCalled();
    expect(mockHls.instances).toHaveLength(0);
  });

  it("reloads HLS at the interrupted position once after a segment returns 404", async () => {
    audioService.updateAudioSource(mockTrack, true);
    await vi.dynamicImportSettled();
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    audioService.setTime(45);
    const original = mockHls.instances[0];
    const missingSegment = {
      fatal: false,
      details: "fragLoadError",
      response: { code: 404 },
    };
    original.on.mock.calls[0][1]("hlsError", missingSegment);
    await vi.dynamicImportSettled();

    expect(original.destroy).toHaveBeenCalledOnce();
    expect(mockHls.instances).toHaveLength(2);
    expect(mockHls.instances[1].loadSource).toHaveBeenCalledWith(HLS_URL);
    mockAudio.currentTime = 0;
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    expect(mockAudio.currentTime).toBe(45);
    expect(audioService.isPlaying).toBe(true);

    mockHls.instances[1].on.mock.calls[0][1]("hlsError", missingSegment);
    await vi.dynamicImportSettled();
    expect(mockHls.instances).toHaveLength(2);
    expect(audioService.isPlaying).toBe(false);
  });

  it("starts a new HLS player on manual retry after a fatal error", async () => {
    audioService.updateAudioSource(mockTrack, true);
    await vi.dynamicImportSettled();
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    mockAudio.currentTime = 17;
    mockHls.instances[0].on.mock.calls[0][1]("hlsError", {
      fatal: true,
      details: "manifestLoadError",
    });
    expect(audioService.isPlaying).toBe(false);
    audioService.play();
    await vi.dynamicImportSettled();
    expect(mockHls.instances).toHaveLength(2);
    mockAudio.currentTime = 0;
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    expect(mockAudio.currentTime).toBe(17);
  });

  it("reloads native HLS after a failure once playback has started", () => {
    vi.mocked(mockAudio.canPlayType).mockImplementation((type) =>
      type === "application/vnd.apple.mpegurl" ? "maybe" : "",
    );
    audioService.updateAudioSource(mockTrack, true);
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    mockAudio.currentTime = 6;
    Object.defineProperty(mockAudio, "error", {
      value: { code: 2 },
    });

    mockAudio.dispatchEvent(new Event("error"));
    expect(mockAudio.play).toHaveBeenCalledTimes(2);
    mockAudio.currentTime = 0;
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    expect(mockAudio.currentTime).toBe(6);
    expect(audioService.isPlaying).toBe(true);

    mockAudio.dispatchEvent(new Event("error"));
    expect(mockAudio.play).toHaveBeenCalledTimes(2);
    expect(audioService.isPlaying).toBe(false);
    expect(mockAudio.src).toBe("");

    audioService.play();
    expect(mockAudio.src).toBe(HLS_URL);
    mockAudio.currentTime = 0;
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    expect(mockAudio.currentTime).toBe(6);
  });

  it("reloads native HLS before metadata without losing the requested position", async () => {
    vi.mocked(mockAudio.canPlayType).mockImplementation((type) =>
      type === "application/vnd.apple.mpegurl" ? "maybe" : "",
    );
    const startup = Promise.withResolvers<void>();
    const play = vi.mocked(mockAudio.play).getMockImplementation()!;
    vi.mocked(mockAudio.play).mockImplementationOnce(() => {
      void play();
      return startup.promise;
    });
    audioService.updateAudioSource(mockTrack, true, 45);
    Object.defineProperty(mockAudio, "error", {
      value: { code: 4, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 },
    });

    mockAudio.dispatchEvent(new Event("error"));
    expect(mockAudio.src).toBe(HLS_URL);
    expect(mockAudio.play).toHaveBeenCalledTimes(2);
    startup.reject(new DOMException("Init file missing", "NotSupportedError"));
    await Promise.resolve();
    expect(audioService.isPlaying).toBe(true);

    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    expect(mockAudio.currentTime).toBe(45);
  });

  it("prefers native Opus to HLS without loading until playback starts", async () => {
    vi.mocked(mockAudio.canPlayType).mockReturnValue("probably");
    audioService.updateAudioSource(mockTrack, false);
    expect(mockAudio.src).toBe("");

    audioService.play();
    expect(mockAudio.src).toBe(OPUS_URL);
    expect(mockAudio.load).toHaveBeenCalledOnce();
    expect(mockAudio.play).toHaveBeenCalledOnce();
    await vi.dynamicImportSettled();
    expect(mockHls.instances).toHaveLength(0);
  });

  it("resumes the same position over HLS if native Opus fails", () => {
    vi.mocked(mockAudio.canPlayType).mockReturnValue("probably");
    audioService.updateAudioSource(mockTrack, true);
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    mockAudio.currentTime = 45;

    Object.defineProperty(mockAudio, "paused", { value: true });
    mockAudio.dispatchEvent(new Event("error"));
    expect(mockAudio.src).toBe(HLS_URL);
    expect(mockAudio.play).toHaveBeenCalledTimes(2);
    mockAudio.dispatchEvent(new Event("pause"));
    expect(audioService.isPlaying).toBe(true);
    mockAudio.currentTime = 0;
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    expect(mockAudio.currentTime).toBe(45);
  });

  it("retries over HLS if Opus play rejects before the media error event", async () => {
    vi.mocked(mockAudio.canPlayType).mockReturnValue("probably");
    vi.mocked(mockAudio.play).mockRejectedValueOnce(
      new DOMException("Opus failed", "NotSupportedError"),
    );
    audioService.updateAudioSource(mockTrack, true);
    await Promise.resolve();

    expect(mockAudio.src).toBe(HLS_URL);
    expect(mockAudio.play).toHaveBeenCalledTimes(2);
    expect(audioService.isPlaying).toBe(true);
  });

  it("stops playback if Opus fails and HLS is unavailable", () => {
    vi.stubGlobal("MediaSource", undefined);
    vi.mocked(mockAudio.canPlayType).mockImplementation((type) =>
      type.startsWith("audio/ogg") ? "probably" : "",
    );
    audioService.updateAudioSource(mockTrack, true);
    mockAudio.dispatchEvent(new Event("error"));
    expect(audioService.isPlaying).toBe(false);
  });

  it("does not resume on HLS if the user already paused the failing Opus stream", () => {
    vi.mocked(mockAudio.canPlayType).mockReturnValue("probably");
    audioService.updateAudioSource(mockTrack, true);
    vi.mocked(mockAudio.pause).mockImplementationOnce(() => {
      Object.defineProperty(mockAudio, "paused", { value: true });
    });

    audioService.pause();
    mockAudio.dispatchEvent(new Event("error"));

    expect(mockAudio.src).toBe(HLS_URL);
    expect(mockAudio.play).toHaveBeenCalledOnce();
  });

  it("does not retain playback intent after play succeeds and the browser pauses", async () => {
    vi.mocked(mockAudio.canPlayType).mockReturnValue("probably");
    audioService.updateAudioSource(mockTrack, true);
    await Promise.resolve();
    Object.defineProperty(mockAudio, "paused", { value: true });
    mockAudio.dispatchEvent(new Event("pause"));
    expect(audioService.isPlaying).toBe(false);

    mockAudio.dispatchEvent(new Event("error"));

    expect(mockAudio.src).toBe(HLS_URL);
    expect(mockAudio.play).toHaveBeenCalledOnce();
  });

  it("discards a pending HLS attachment when switching tracks", async () => {
    audioService.updateAudioSource(mockTrack, true);
    audioService.updateAudioSource(
      { ...mockTrack, id: "2", hls_url: "/second.m3u8" },
      true,
    );
    await vi.dynamicImportSettled();

    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:track");
    expect(mockHls.instances).toHaveLength(1);
    expect(mockHls.instances[0].loadSource).toHaveBeenCalledWith(
      "/second.m3u8",
    );
  });

  it("releases the pending source on destroy", async () => {
    audioService.updateAudioSource(mockTrack, true);
    audioService.destroy();
    await vi.dynamicImportSettled();

    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:track");
    expect(mockAudio.src).toBe("");
    expect(mockHls.instances).toHaveLength(0);
  });

  it("should request playback when advancing after track end", () => {
    audioService.updateAudioSource(mockTrack, false);
    audioService.setRepeat(false);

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
    expect(audioService.currentTime).toBe(45);
  });

  it("resets the media element if track is null", () => {
    audioService.updateAudioSource(null, true);

    expect(mockAudio.src).toBe("");
    expect(mockAudio.load).toHaveBeenCalledOnce();
  });

  it.each(["MediaSource", "native HLS", "native Opus"])(
    "clears an active %s source when the selection becomes null",
    async (mode) => {
      mockHls.isSupported.mockReturnValue(mode === "MediaSource");
      vi.mocked(mockAudio.canPlayType).mockImplementation((type) =>
        (type.startsWith("audio/ogg") && mode === "native Opus") ||
        (type === "application/vnd.apple.mpegurl" && mode === "native HLS")
          ? "maybe"
          : "",
      );
      audioService.initializeState(0.7, true, true);
      audioService.updateAudioSource(mockTrack, true, 32);
      await vi.dynamicImportSettled();
      mockAudio.dispatchEvent(new Event("loadedmetadata"));
      Object.defineProperty(mockAudio, "buffered", {
        configurable: true,
        value: { length: 1, start: () => 0, end: () => 60 },
      });
      mockAudio.dispatchEvent(new Event("progress"));
      audioService.startSeeking();
      audioService.seek(45);
      expect(audioService.isPlaying).toBe(true);
      expect(audioService.duration).toBe(180);
      expect(audioService.currentBufferedRanges).toHaveLength(1);

      audioService.updateAudioSource(null, false);

      expect(mockAudio.pause).toHaveBeenCalledOnce();
      if (mode === "MediaSource") {
        expect(mockHls.instances[0].destroy).toHaveBeenCalledOnce();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:track");
      }
      expect(mockAudio.src).toBe("");
      expect(audioService.isPlaying).toBe(false);
      expect(audioService.currentTime).toBe(0);
      expect(audioService.duration).toBe(0);
      expect(audioService.currentBufferedRanges).toEqual([]);
      expect(document.title).toBe("");
      expect(audioService.volume).toBe(0.7);
      expect(audioService.isMuted).toBe(true);
      expect(audioService.isRepeat).toBe(true);
      audioService.play();
      mockAudio.dispatchEvent(new Event("ended"));
      expect(mockAudio.play).toHaveBeenCalledOnce();
      expect(trackStore.nextTrack).not.toHaveBeenCalled();

      audioService.updateAudioSource(mockTrack, false);
      mockAudio.currentTime = 5;
      mockAudio.dispatchEvent(new Event("timeupdate"));
      expect(audioService.currentTime).toBe(5);
      audioService.play();
      await vi.dynamicImportSettled();
      if (mode === "MediaSource") expect(mockHls.instances).toHaveLength(2);
      else
        expect(mockAudio.src).toBe(mode === "native Opus" ? OPUS_URL : HLS_URL);
    },
  );

  it("does not load a cleared pending source when old metadata arrives", () => {
    audioService.updateAudioSource(mockTrack, false, 42);
    audioService.updateAudioSource(null, false);
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    mockAudio.currentTime = 42;
    mockAudio.dispatchEvent(new Event("timeupdate"));
    mockAudio.dispatchEvent(new Event("progress"));
    expect(mockHls.instances).toHaveLength(0);
    expect(audioService.currentTime).toBe(0);
    expect(audioService.duration).toBe(0);
    expect(audioService.currentBufferedRanges).toEqual([]);
  });

  it("replaces a pending initial seek when the selection changes before metadata loads", async () => {
    audioService.updateAudioSource(mockTrack, false, 42);
    audioService.updateAudioSource(
      { ...mockTrack, id: "2", hls_url: "/second.m3u8" },
      false,
      12,
    );
    mockAudio.dispatchEvent(new Event("loadedmetadata"));
    expect(mockAudio.currentTime).toBe(12);
    await vi.dynamicImportSettled();
    expect(mockHls.instances).toHaveLength(1);
    expect(mockHls.instances[0].loadSource).toHaveBeenCalledWith(
      "/second.m3u8",
    );
  });

  it("should play audio", () => {
    audioService.updateAudioSource(mockTrack, false);
    audioService.play();
    expect(mockAudio.play).toHaveBeenCalled();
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
    expect(audioService.currentTime).toBe(15);
    expect(mockAudio.currentTime).toBe(0);

    // End seeking (should update audio element)
    audioService.endSeeking(30);
    expect(audioService.currentTime).toBe(30);
    expect(mockAudio.currentTime).toBe(30);
  });

  it("should ignore timeupdate events during seeking", () => {
    // Set initial time
    audioService.setTime(10);
    expect(audioService.currentTime).toBe(10);

    // Start seeking
    audioService.startSeeking();

    // Seek to a new time
    audioService.seek(20);
    expect(audioService.currentTime).toBe(20);

    // Simulate timeupdate event during seeking
    mockAudio.currentTime = 15;
    const addEventListenerMock =
      mockAudio.addEventListener as unknown as ReturnType<typeof vi.fn>;
    const timeUpdateHandler = addEventListenerMock.mock.calls.find(
      (call: unknown[]) => call[0] === "timeupdate",
    )?.[1] as () => void;

    timeUpdateHandler();

    // Current time should still be the seek value, not the audio element's time
    expect(audioService.currentTime).toBe(20);
  });

  it("should toggle repeat state", () => {
    expect(audioService.isRepeat).toBe(false);
    audioService.toggleRepeat();
    expect(audioService.isRepeat).toBe(true);
    audioService.toggleRepeat();
    expect(audioService.isRepeat).toBe(false);
  });

  it("should set repeat state", () => {
    audioService.setRepeat(true);
    expect(audioService.isRepeat).toBe(true);
    audioService.setRepeat(false);
    expect(audioService.isRepeat).toBe(false);
  });

  it("should initialize state with repeat", () => {
    audioService.initializeState(0.8, true, true);
    expect(audioService.volume).toBe(0.8);
    expect(audioService.isMuted).toBe(true);
    expect(audioService.isRepeat).toBe(true);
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
    vi.mocked(mockAudio.canPlayType).mockReturnValue("probably");
    audioService.updateAudioSource(mockTrack, true);
    audioService.setRepeat(true);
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

    expect(audioService.isPlaying).toBe(true);
  });

  it("should set document.title when updateAudioSource is called with new track", () => {
    audioService.updateAudioSource(mockTrack, true);

    expect(document.title).toBe("Test Artist - Test Track");
  });

  it("refreshes metadata for the same track without restarting its source", async () => {
    audioService.updateAudioSource(mockTrack, true);
    audioService.setTime(25);
    audioService.updateAudioSource(
      { ...mockTrack, title: "Edited Track" },
      true,
    );

    expect(document.title).toBe("Test Artist - Edited Track");
    expect(audioService.currentTime).toBe(25);
    expect(mockAudio.play).toHaveBeenCalledOnce();
    await vi.dynamicImportSettled();
    expect(mockHls.instances).toHaveLength(1);
    expect(mockHls.instances[0].destroy).not.toHaveBeenCalled();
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

  it("should seek to initial time after metadata loads", async () => {
    audioService.updateAudioSource(mockTrack, false, 42);

    mockAudio.dispatchEvent(new Event("loadedmetadata"));

    expect(mockAudio.currentTime).toBe(42);
    await vi.dynamicImportSettled();
    expect(mockHls.instances[0].loadSource).toHaveBeenCalledWith(HLS_URL);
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

      expect(audioService.currentBufferedRanges).toEqual([
        { start: 0, end: 30 },
        { start: 60, end: 120 },
      ]);
      expect(get(audioService.currentBufferedRangesStore)).toEqual(
        audioService.currentBufferedRanges,
      );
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

      expect(audioService.currentBufferedRanges).toEqual([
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
      expect(audioService.currentBufferedRanges).toHaveLength(1);

      audioService.updateAudioSource({ ...mockTrack, id: "2" }, false);
      expect(audioService.currentBufferedRanges).toEqual([]);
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

      expect(audioService.currentBufferedRanges).toEqual([]);
    });
  });
});
