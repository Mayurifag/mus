import { vi } from "vitest";
import { describe, it, expect, beforeEach } from "vitest";
import { render, screen } from "@testing-library/svelte";
import type { Track } from "$lib/types";
import "@testing-library/jest-dom/vitest";

// Mock the trackStore
const mockTrackStoreData = vi.hoisted(() => ({
  currentTrackIndex: 0,
  currentTrack: null as Track | null,
  tracks: [] as Track[],
  tracksLoading: false,
  selectedArtist: null as string | null,
  selectedCategory: null as string | null,
}));

const mockTrackStore = vi.hoisted(() => ({
  subscribe: vi.fn((callback: (value: typeof mockTrackStoreData) => void) => {
    callback(mockTrackStoreData);
    return () => {};
  }),
  ...mockTrackStoreData,
  clearArtistFilter: vi.fn(),
}));

vi.mock("$lib/stores/trackStore", async () => {
  const { derived } = await import("svelte/store");
  return {
    trackStore: mockTrackStore,
    tracksStore: derived(mockTrackStore, (state) => state.tracks),
    selectedArtistStore: derived(
      mockTrackStore,
      (state) => state.selectedArtist,
    ),
  };
});

// Mock the TrackItem component
vi.mock("./TrackItem.svelte", () => ({
  default: vi.fn().mockImplementation(() => ({
    $$typeof: Symbol.for("svelte.component"),
  })),
}));

import TrackList from "./TrackList.svelte";
import TrackItem from "./TrackItem.svelte";

describe("TrackList component", () => {
  let mockTracks: Track[];

  beforeEach(() => {
    mockTracks = [
      {
        id: "1",
        title: "Song 1",
        artist: "Artist 1",
        duration: 180,
        filename: "song1.mp3",
        has_cover: true,
        cover_small_url: "/api/v1/tracks/1/covers/small.webp",
        cover_original_url: "/api/v1/tracks/1/covers/original.webp",
        opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
        tags: [],
        updated_at: 1640995200,
      },
      {
        id: "2",
        title: "Song 2",
        artist: "Artist 2",
        duration: 240,
        filename: "song2.mp3",
        has_cover: false,
        cover_small_url: null,
        cover_original_url: null,
        opus_url: "/api/v1/tracks/2/opus-96k-v1.opus",
        tags: [],
        updated_at: 1640995300,
      },
    ];

    // Clear mocks
    vi.mocked(TrackItem).mockClear();
    mockTrackStoreData.selectedArtist = null;
    mockTrackStoreData.selectedCategory = null;
    mockTrackStoreData.currentTrack = null;
    mockTrackStoreData.tracksLoading = false;
  });

  it("shows placeholders instead of the empty state while loading", () => {
    mockTrackStoreData.tracks = [];
    mockTrackStoreData.tracksLoading = true;
    render(TrackList);

    expect(
      screen.getByRole("status", { name: "Loading tracks" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No tracks available/)).not.toBeInTheDocument();
    expect(screen.getByTestId("track-list")).toHaveAttribute(
      "aria-busy",
      "true",
    );
  });

  it("renders empty state messages when no tracks are available", () => {
    mockTrackStoreData.tracks = [];
    render(TrackList);

    expect(screen.getByText(/No tracks available/)).toBeInTheDocument();
  });

  it("shows artist back button", () => {
    mockTrackStoreData.tracks = mockTracks;
    mockTrackStoreData.selectedArtist = "Artist 1";

    render(TrackList);

    expect(
      screen.getByRole("button", { name: "Back to all songs" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Artist 1")).toBeInTheDocument();
    expect(screen.getByText("1 song")).toBeInTheDocument();
  });

  it.each(["artist", "category"])(
    "keeps full-library row indexes when filtering by %s",
    (filter) => {
      const cover = { name: "cover", display_name: "Cover" };
      mockTrackStoreData.tracks = [
        { ...mockTracks[0], artist: "Artist 10" },
        { ...mockTracks[1], artist: "Artist 2; Artist 1", tags: [cover] },
        { ...mockTracks[0], id: "3" },
        { ...mockTracks[0], id: "4", artist: "Other", tags: [cover] },
      ];
      if (filter === "artist") mockTrackStoreData.selectedArtist = "Artist 1";
      else mockTrackStoreData.selectedCategory = "cover";

      render(TrackList);

      const rows = vi.mocked(TrackItem).mock.calls.map(([, props]) => ({
        id: props.track.id,
        index: props.index,
      }));
      expect(rows).toEqual([
        { id: "2", index: 1 },
        filter === "artist" ? { id: "3", index: 2 } : { id: "4", index: 3 },
      ]);
      expect(screen.getByText("2 songs")).toBeInTheDocument();
    },
  );

  it("renders every track in a large library", () => {
    mockTrackStoreData.tracks = Array.from({ length: 600 }, (_, index) => ({
      ...mockTracks[0],
      id: String(index),
    }));

    render(TrackList);

    expect(TrackItem).toHaveBeenCalledTimes(600);
  });
});
