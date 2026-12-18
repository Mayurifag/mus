/**
 * @vitest-environment jsdom
 * @vitest-environment-options { "url": "http://localhost:5173" }
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, fireEvent, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import type { AudioService } from "$lib/services/AudioService";
import { trackStore } from "$lib/stores/trackStore";
import type { TimeRange, Track } from "$lib/types";
import { writable } from "svelte/store";
import PlayerFooter from "./PlayerFooter.svelte";

const track: Track = {
  id: "1",
  title: "Test Track",
  artist: "Test Artist",
  filename: "test.mp3",
  updated_at: 1,
  duration: 180,
  has_cover: true,
  cover_small_url: "/api/v1/tracks/1/covers/small.webp",
  cover_original_url: "/api/v1/tracks/1/covers/original.webp",
  opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
  tags: [],
};

function mockAudioService(overrides: Partial<AudioService> = {}): AudioService {
  return {
    isPlayingStore: writable(false),
    isMutedStore: writable(false),
    currentTimeStore: writable(0),
    durationStore: writable(0),
    volumeStore: writable(1),
    isRepeatStore: writable(false),
    currentBufferedRangesStore: writable<TimeRange[]>([]),
    toggleRepeat: vi.fn(),
    ...overrides,
  } as unknown as AudioService;
}

describe("PlayerFooter component", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    trackStore.reset();
    trackStore.setTracks([track]);
  });

  it("should show the original cover in the desktop footer", () => {
    const { container } = render(PlayerFooter);
    const cover = container.querySelector('img[alt="Album Cover"]');

    expect(cover?.getAttribute("src")).toBe(
      "/api/v1/tracks/1/covers/original.webp",
    );
  });

  it("shows the artist and title in the mobile footer", () => {
    const { container } = render(PlayerFooter);
    const mobileContainer = container.querySelector(".sm700\\:hidden");
    expect(mobileContainer).toHaveTextContent("Test Artist - Test Track");
  });

  it("should toggle repeat state when repeat button is clicked", async () => {
    const toggleRepeat = vi.fn();
    const audioService = mockAudioService({ toggleRepeat });

    const { container } = render(PlayerFooter, {
      audioService,
    });

    const repeatButton = container.querySelector(
      'button[aria-label="Toggle Repeat"]',
    );
    expect(repeatButton).toBeTruthy();

    await fireEvent.click(repeatButton as Element);
    expect(toggleRepeat).toHaveBeenCalledOnce();
  });

  it.each([0, 1])(
    "discards a drag across tracks on footer slider %i",
    async (index) => {
      trackStore.addTrack({ ...track, id: "2", title: "Next track" });
      const seek = vi.fn();
      const endSeeking = vi.fn();
      const audioService = mockAudioService({
        durationStore: writable(180),
        startSeeking: vi.fn(),
        seek,
        endSeeking,
      });
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, 180, 8),
      );
      render(PlayerFooter, { audioService });
      const slider = () =>
        screen.getAllByRole("slider", { name: "Playback position" })[index];
      await fireEvent.pointerDown(slider(), { button: 0, clientX: 60 });
      expect(seek).toHaveBeenCalledWith(60);
      trackStore.nextTrack();
      await tick();
      await fireEvent.pointerMove(document, { clientX: 90 });
      await fireEvent.pointerUp(document);
      expect(endSeeking).not.toHaveBeenCalled();
      await fireEvent.pointerDown(slider(), { button: 0, clientX: 30 });
      await fireEvent.pointerUp(document);
      expect(endSeeking).toHaveBeenCalledWith(30);
    },
  );

  describe("buffered ranges integration", () => {
    it("should pass buffered ranges to progress slider", () => {
      const bufferedRanges: TimeRange[] = [
        { start: 10, end: 50 },
        { start: 80, end: 120 },
      ];

      const mockBufferedRangesStore = writable(bufferedRanges);
      const mockDurationStore = writable(180);
      const mockCurrentTimeStore = writable(30);
      const audioService = mockAudioService({
        currentBufferedRangesStore: mockBufferedRangesStore,
        durationStore: mockDurationStore,
        currentTimeStore: mockCurrentTimeStore,
      });

      const { container } = render(PlayerFooter, {
        audioService,
      });

      const bufferedSegments = container.querySelectorAll(".bg-accent\\/20");
      expect(bufferedSegments).toHaveLength(4);
    });

    it("should work without audioService", () => {
      const { container } = render(PlayerFooter);
      const bufferedSegments = container.querySelectorAll(".bg-accent\\/20");
      expect(bufferedSegments).toHaveLength(0);
    });
  });
});
