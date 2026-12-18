import { describe, it, expect, beforeEach, vi } from "vitest";
import { get } from "svelte/store";
import { render, screen, fireEvent } from "@testing-library/svelte";
import type { Track, TimeRange } from "$lib/types";
import type { AudioService } from "$lib/services/AudioService";
import "@testing-library/jest-dom/vitest";
import TrackItem from "./TrackItem.svelte";
import { trackStore } from "$lib/stores/trackStore";
import { permissionsStore } from "$lib/stores/permissionsStore";

describe("TrackItem component", () => {
  let mockTrack: Track;

  beforeEach(() => {
    mockTrack = {
      id: "1",
      title: "Test Song",
      artist: "Test Artist",
      duration: 180,
      filename: "test-track.mp3",
      has_cover: true,
      cover_small_url: "/api/v1/tracks/1/covers/small.webp",
      cover_original_url: "/api/v1/tracks/1/covers/original.webp",
      opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
      tags: [],
      updated_at: 1640995200,
    };

    trackStore.reset();
    trackStore.setTracks([mockTrack, { ...mockTrack, id: "2" }]);
    trackStore.setCurrentTrackIndex(1);
    permissionsStore.set({ can_write_music_files: false });
  });

  it("renders track details correctly", () => {
    render(TrackItem, {
      track: mockTrack,
      index: 0,
      isSelected: false,
    });

    expect(screen.getByText("Test Song")).toBeInTheDocument();
    expect(screen.getByText("Test Artist")).toBeInTheDocument();
    expect(screen.getByText("3:00")).toBeInTheDocument(); // 180 seconds formatted
    expect(screen.getByAltText("Album art for Test Song")).toBeInTheDocument();
  });

  it("renders placeholder for missing cover art", () => {
    const trackWithoutCover = {
      ...mockTrack,
      has_cover: false,
      cover_small_url: null,
    };
    render(TrackItem, {
      track: trackWithoutCover,
      index: 0,
      isSelected: false,
    });

    expect(screen.getByAltText("No Album Cover")).toBeInTheDocument();
  });

  it("renders progress slider when track is selected", () => {
    render(TrackItem, { track: mockTrack, index: 0, isSelected: true });

    const progressSlider = screen.getByTestId("track-progress-slider");
    expect(progressSlider).toBeInTheDocument();
  });

  it("does not toggle playback when selected track slider is clicked", async () => {
    const audioService = {
      play: vi.fn(),
      pause: vi.fn(),
      startSeeking: vi.fn(),
      seek: vi.fn(),
      endSeeking: vi.fn(),
    } as unknown as AudioService;

    render(TrackItem, {
      track: mockTrack,
      index: 0,
      isSelected: true,
      isPlaying: false,
      audioService,
      duration: 180,
      currentTime: 30,
    });

    const progressSlider = screen.getByTestId("track-progress-slider");
    await fireEvent.mouseDown(progressSlider, { button: 0 });
    await fireEvent.mouseUp(progressSlider, { button: 0 });

    expect(audioService.play).not.toHaveBeenCalled();
    expect(audioService.pause).not.toHaveBeenCalled();
  });

  it("does not render progress slider when track is not selected", () => {
    render(TrackItem, {
      track: mockTrack,
      index: 0,
      isSelected: false,
      bufferedRanges: [{ start: 10, end: 50 }],
    });

    const progressSlider = screen.queryByTestId("track-progress-slider");
    expect(progressSlider).not.toBeInTheDocument();
  });

  it("includes track ID in the element ID for scroll targeting", () => {
    const { container } = render(TrackItem, {
      track: mockTrack,
      index: 0,
      isSelected: true,
    });

    const trackItemDiv = container.querySelector('[data-testid="track-item"]');
    expect(trackItemDiv?.id).toBe(`track-item-${mockTrack.id}`);
  });

  it("opens the editor without playing the track", async () => {
    permissionsStore.set({ can_write_music_files: true });
    const onEdit = vi.fn();
    render(TrackItem, { track: mockTrack, index: 0, onEdit });

    const edit = screen.getByRole("button", { name: "Edit track" });
    await fireEvent.mouseDown(edit, { button: 0 });
    await fireEvent.mouseUp(edit, { button: 0 });
    await fireEvent.click(edit);
    await fireEvent.keyDown(edit, { key: "Enter" });

    expect(onEdit).toHaveBeenCalledWith(mockTrack);
    expect(get(trackStore).currentTrackId).toBe("2");
  });

  it("renders title-derived category links", async () => {
    render(TrackItem, {
      track: {
        ...mockTrack,
        title: "Test Song (Right version)",
        tags: [{ name: "right-version", display_name: "Right version" }],
      },
      index: 0,
      isSelected: false,
    });

    await fireEvent.click(
      screen.getByRole("button", { name: "Show Right version songs" }),
    );

    expect(get(trackStore).selectedCategory).toBe("right-version");
    expect(get(trackStore).currentTrackId).toBe("2");
  });

  it("only plays once when Enter is held down", async () => {
    render(TrackItem, { track: mockTrack, index: 0 });
    const play = screen.getByRole("button", { name: "Play Test Song" });
    await fireEvent.click(play);
    expect(get(trackStore).currentTrackId).toBe("1");
    expect(await fireEvent.keyDown(play, { key: "Enter", repeat: true })).toBe(
      false,
    );
  });

  it("filters by artist when artist is clicked", async () => {
    render(TrackItem, { track: mockTrack, index: 0, isSelected: false });

    const artistButton = screen.getByRole("button", {
      name: "Show Test Artist songs",
    });
    await fireEvent.mouseDown(artistButton, { button: 0 });
    await fireEvent.mouseUp(artistButton, { button: 0 });
    await fireEvent.click(artistButton);

    expect(get(trackStore).selectedArtist).toBe("Test Artist");
    expect(get(trackStore).currentTrackId).toBe("2");
  });

  it("renders duplicate artists once", () => {
    mockTrack.artist = "Test Artist; Test Artist";
    trackStore.setTracks([mockTrack, { ...mockTrack, id: "2" }]);

    render(TrackItem, { track: mockTrack, index: 0, isSelected: false });

    expect(
      screen.getAllByRole("button", { name: "Show Test Artist songs" }),
    ).toHaveLength(1);
  });

  it("renders spaces after artist separators", () => {
    mockTrack.artist = "Artist A; Artist B";
    trackStore.setTracks([mockTrack, { ...mockTrack, id: "2" }]);

    render(TrackItem, { track: mockTrack, index: 0, isSelected: false });

    expect(screen.getByTestId("track-item")).toHaveTextContent(
      "Artist A, Artist B",
    );
  });

  it("shows an already selected artist as plain text", () => {
    trackStore.setArtistFilter("Test Artist");
    render(TrackItem, { track: mockTrack, index: 0, isSelected: false });

    expect(
      screen.queryByRole("button", {
        name: "Show Test Artist songs",
      }),
    ).not.toBeInTheDocument();

    expect(screen.getByText("Test Artist")).toBeVisible();
  });

  it("shows a one-song artist as plain text", () => {
    trackStore.setTracks([mockTrack]);
    render(TrackItem, { track: mockTrack, index: 0, isSelected: false });

    expect(
      screen.queryByRole("button", {
        name: "Show Test Artist songs",
      }),
    ).not.toBeInTheDocument();

    expect(screen.getByText("Test Artist")).toBeVisible();
  });

  describe("buffered ranges integration", () => {
    it("should pass buffered ranges to slider when isSelected and bufferedRanges prop is provided", () => {
      const bufferedRanges: TimeRange[] = [
        { start: 10, end: 50 },
        { start: 80, end: 120 },
      ];

      const { container } = render(TrackItem, {
        track: mockTrack,
        index: 0,
        isSelected: true,
        bufferedRanges,
        duration: 180,
        currentTime: 30,
        isPlaying: false,
      });

      const bufferedSegments = container.querySelectorAll(".bg-accent\\/20");
      expect(bufferedSegments).toHaveLength(2);
    });

    it("should not show buffered ranges when bufferedRanges prop is undefined", () => {
      const { container } = render(TrackItem, {
        track: mockTrack,
        index: 0,
        isSelected: true,
        audioService: undefined,
        duration: 180,
        currentTime: 30,
        isPlaying: false,
      });

      const bufferedSegments = container.querySelectorAll(".bg-accent\\/20");
      expect(bufferedSegments).toHaveLength(0);
    });
  });
});
