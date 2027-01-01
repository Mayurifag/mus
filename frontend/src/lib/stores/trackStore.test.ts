import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { get } from "svelte/store";
import {
  artistCountsStore,
  categoryCountsStore,
  trackStore,
} from "./trackStore";
import { trackIndex } from "./trackNavigation";
import { getNextTrackForPreload } from "$lib/services/streamPreloadService";
import type { Track } from "$lib/types";

describe("trackStore", () => {
  const mockTracks: Track[] = [
    {
      id: "1",
      title: "Test Track 1",
      artist: "Test Artist 1",
      duration: 180,
      filename: "track1.mp3",
      has_cover: true,
      cover_small_url: "/api/v1/tracks/1/covers/small.webp",
      cover_original_url: "/api/v1/tracks/1/covers/original.webp",
      opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
      tags: [],
      updated_at: 1640995200,
    },
    {
      id: "2",
      title: "Test Track 2",
      artist: "Test Artist 2",
      duration: 240,
      filename: "track2.mp3",
      has_cover: true,
      cover_small_url: "/api/v1/tracks/2/covers/small.webp",
      cover_original_url: "/api/v1/tracks/2/covers/original.webp",
      opus_url: "/api/v1/tracks/2/opus-96k-v1.opus",
      tags: [],
      updated_at: 1640995300,
    },
    {
      id: "3",
      title: "Test Track 3",
      artist: "Test Artist 3",
      duration: 200,
      filename: "track3.mp3",
      has_cover: false,
      cover_small_url: null,
      cover_original_url: null,
      opus_url: "/api/v1/tracks/3/opus-96k-v1.opus",
      tags: [],
      updated_at: 1640995400,
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    trackStore.reset();
  });

  it("should initialize with default values", () => {
    const state = get(trackStore);
    expect(state.tracks).toEqual([]);
    expect(state.tracksLoading).toBe(true);
    expect(state.currentTrackIndex).toBeNull();
    expect(state.playHistory).toEqual([]);
    expect(state.historyPosition).toBe(-1);
    expect(state.currentTrack).toBeNull();
    expect(state.currentTrackId).toBeNull();
    expect(state.playHistoryIds).toEqual([]);
    expect(state.is_shuffle).toBe(false);
    expect(state.selectedArtist).toBeNull();
  });

  it("should set tracks and maintain current track index if possible", () => {
    trackStore.setTracks(mockTracks);
    expect(get(trackStore).tracks).toEqual(mockTracks);
    expect(get(trackStore).tracksLoading).toBe(false);
    expect(get(trackStore).currentTrackIndex).toBe(0);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[0]);

    trackStore.setCurrentTrackIndex(1);
    expect(get(trackStore).currentTrackIndex).toBe(1);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[1]);

    const updatedTracks = [mockTracks[1], mockTracks[2], mockTracks[0]];
    trackStore.setTracks(updatedTracks);

    expect(get(trackStore).currentTrackIndex).toBe(0);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[1]);
  });

  it("refreshes categories even when the audio ID and timestamp are unchanged", () => {
    trackStore.setTracks(mockTracks);
    trackStore.enqueue("2", "last");
    const refreshed = structuredClone(mockTracks);
    refreshed[1].tags = [{ name: "ost", display_name: "OST" }];
    trackStore.setTracks(refreshed);
    expect(get(trackStore).queue[0].tags).toEqual(refreshed[1].tags);
  });

  it("keeps unchanged tracks across a recovery snapshot with a different order", () => {
    trackStore.setTracks(mockTracks);
    trackStore.enqueue("2", "last");
    const edited = { ...mockTracks[1], title: "Edited" };
    const added = { ...mockTracks[0], id: "4" };
    trackStore.setTracks(structuredClone([added, edited, mockTracks[0]]));

    const state = get(trackStore);
    expect(state.currentTrack).toBe(mockTracks[0]);
    expect(state.currentTrackIndex).toBe(2);
    expect(state.queue).toEqual([edited]);
    expect(trackIndex(state.tracks, "3")).toBe(-1);
    expect(trackIndex(state.tracks, "4")).toBe(0);
  });

  it("only publishes affected counts and keeps old indexes valid across edits", () => {
    trackStore.setTracks(mockTracks);
    const artists = vi.fn();
    const categories = vi.fn();
    const stopArtists = artistCountsStore.subscribe(artists);
    const stopCategories = categoryCountsStore.subscribe(categories);
    try {
      const edited = { ...mockTracks[0], title: "Edited" };
      trackStore.updateTrack(edited);
      const before = get(trackStore).tracks;
      expect(get(trackStore).currentTrack).toBe(edited);
      expect(artists).toHaveBeenCalledOnce();
      expect(categories).toHaveBeenCalledOnce();

      trackStore.updateTrack({ ...edited, id: "new", artist: "Other" }, "1");
      const after = get(trackStore).tracks;
      expect(trackIndex(before, "1")).toBe(0);
      expect(trackIndex(before, "new")).toBe(-1);
      expect(trackIndex(after, "1")).toBe(-1);
      expect(trackIndex(after, "new")).toBe(0);
      expect(artists).toHaveBeenCalledTimes(2);
      expect(categories).toHaveBeenCalledOnce();
      trackStore.updateTrack({
        ...after[0],
        tags: [{ name: "cover", display_name: "Cover" }],
      });
      expect(categories).toHaveBeenLastCalledWith({ cover: 1 });
      expect(artists).toHaveBeenCalledTimes(2);
    } finally {
      stopArtists();
      stopCategories();
    }
  });

  it("should derive artist counts from tracks", () => {
    const tracks: Track[] = [
      { ...mockTracks[0], artist: "Artist A; Artist B; Artist A" },
      { ...mockTracks[1], artist: "Artist A" },
      { ...mockTracks[2], artist: "Artist C; __proto__; toString" },
    ];

    trackStore.setTracks(tracks);

    let counts = get(artistCountsStore);
    expect(counts).toMatchObject({
      "Artist A": 2,
      "Artist B": 1,
      "Artist C": 1,
      toString: 1,
    });
    expect(Object.getOwnPropertyDescriptor(counts, "__proto__")?.value).toBe(1);

    trackStore.updateTrack({ ...tracks[0], artist: "Artist B" });

    counts = get(artistCountsStore);
    expect(counts).toMatchObject({
      "Artist A": 1,
      "Artist B": 1,
      "Artist C": 1,
      toString: 1,
    });
    expect(Object.getOwnPropertyDescriptor(counts, "__proto__")?.value).toBe(1);

    const reportCounts = vi.fn();
    const unsubscribe = artistCountsStore.subscribe(reportCounts);
    try {
      trackStore.setCurrentTrackIndex(1);
      trackStore.toggleShuffle();
      expect(reportCounts).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it.each([0, 2])(
    "reconciles shuffle history at cursor %i after a refresh misses an edit and a deletion",
    (position) => {
      trackStore.setTracks(mockTracks);
      trackStore.setCurrentTrackIndex(1);
      trackStore.setShuffle(true);
      trackStore.enqueue("1", "last");
      trackStore.enqueue("3", "last");
      trackStore.nextTrack();
      trackStore.nextTrack();
      for (let cursor = 2; cursor > position; cursor--)
        trackStore.previousTrack();
      expect(get(trackStore).currentTrack).toEqual(
        mockTracks[position === 0 ? 1 : 2],
      );
      const updated = { ...mockTracks[2], title: "Refreshed title" };

      trackStore.setTracks([mockTracks[1], updated]);

      expect(get(trackStore).playHistory).toEqual([mockTracks[1], updated]);
      expect(get(trackStore).historyPosition).toBe(position === 0 ? 0 : 1);
      if (position === 2) trackStore.previousTrack();
      trackStore.nextTrack();
      expect(get(trackStore).currentTrack).toBe(updated);
      expect(get(trackStore).currentTrackIndex).toBe(1);
    },
  );

  it("keeps selection, history, and library order when an audio edit changes the content ID", () => {
    trackStore.setTracks(mockTracks);
    trackStore.setCurrentTrackIndex(1);
    const edited = { ...mockTracks[1], id: "new-content-hash", duration: 210 };
    trackStore.updateTrack(edited, mockTracks[1].id);
    const state = get(trackStore);
    expect(state.tracks).toEqual([mockTracks[0], edited, mockTracks[2]]);
    expect(state.currentTrackIndex).toBe(1);
    expect(state.currentTrack).toEqual(edited);
    expect(state.playHistory).toEqual([edited]);
    expect(state.currentTrackId).toBe(edited.id);
    expect(state.playHistoryIds).toEqual([edited.id]);
    expect(state.currentTrack).toBe(state.tracks[1]);
    expect(state.playHistory[0]).toBe(state.tracks[1]);
  });

  it("should set currentTrackIndex to null when tracks array is empty", () => {
    trackStore.setTracks(mockTracks);
    expect(get(trackStore).currentTrackIndex).toBe(0);

    trackStore.setTracks([]);
    expect(get(trackStore).tracks).toEqual([]);
    expect(get(trackStore).tracksLoading).toBe(false);
    expect(get(trackStore).currentTrackIndex).toBeNull();
  });

  it("finishes loading an empty library", () => {
    trackStore.setTracks([]);
    expect(get(trackStore).tracksLoading).toBe(false);
  });

  it("should not auto-select first track when current track already exists", () => {
    // First set tracks normally (auto-selects first track)
    trackStore.setTracks(mockTracks);
    expect(get(trackStore).currentTrackIndex).toBe(0);

    // Set current track to something else
    trackStore.setCurrentTrackIndex(1);
    expect(get(trackStore).currentTrackIndex).toBe(1);

    // Setting tracks again should preserve the current track if it exists in new tracks
    trackStore.setTracks(mockTracks);
    expect(get(trackStore).currentTrackIndex).toBe(1);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[1]);
  });

  it("should replace auto-selected track when setting different track during initialization", () => {
    // Simulate page initialization: auto-select first track
    trackStore.setTracks(mockTracks);
    let state = get(trackStore);
    expect(state.currentTrackIndex).toBe(0);
    expect(state.playHistory).toEqual([mockTracks[0]]);
    expect(state.historyPosition).toBe(0);

    // Simulate backend restoration setting a different track
    trackStore.setCurrentTrackIndex(2);
    state = get(trackStore);
    expect(state.currentTrackIndex).toBe(2);
    expect(state.currentTrack).toEqual(mockTracks[2]);
    // History should contain only the backend track, not both
    expect(state.playHistory).toEqual([mockTracks[2]]);
    expect(state.historyPosition).toBe(0);
  });

  it("should update current track index correctly", () => {
    trackStore.setTracks(mockTracks);

    trackStore.setCurrentTrackIndex(2);
    expect(get(trackStore).currentTrackIndex).toBe(2);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[2]);

    trackStore.setCurrentTrackIndex(null);
    expect(get(trackStore).currentTrackIndex).toBeNull();
    expect(get(trackStore).currentTrack).toBeNull();

    trackStore.setCurrentTrackIndex(10);
    expect(get(trackStore).currentTrackIndex).toBeNull();
  });

  it("should play track and reset history", () => {
    trackStore.setTracks(mockTracks);

    // Playing the same track (0) that's already current should not change anything
    trackStore.playTrack(0);
    expect(get(trackStore).currentTrackIndex).toBe(0);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[0]);
    expect(get(trackStore).playHistory).toEqual([mockTracks[0]]);
    expect(get(trackStore).historyPosition).toBe(0);

    // Playing a different track should reset history to only contain the new track
    trackStore.playTrack(1);
    expect(get(trackStore).currentTrackIndex).toBe(1);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[1]);
    expect(get(trackStore).playHistory).toEqual([mockTracks[1]]);
    expect(get(trackStore).historyPosition).toBe(0);
    expect(get(trackStore).playRequestId).toBe(1);

    trackStore.playTrack(2);
    expect(get(trackStore).currentTrackIndex).toBe(2);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[2]);
    expect(get(trackStore).playHistory).toEqual([mockTracks[2]]);
    expect(get(trackStore).historyPosition).toBe(0);
    expect(get(trackStore).playRequestId).toBe(2);
  });

  it("should add tracks from scan events without duplicating existing tracks", () => {
    trackStore.setTracks(mockTracks);

    const scannedTrack: Track = {
      id: "4",
      title: "Scanned Track",
      artist: "Scanned Artist",
      duration: 220,
      filename: "scanned.mp3",
      has_cover: false,
      cover_small_url: null,
      cover_original_url: null,
      opus_url: "/api/v1/tracks/4/opus-96k-v1.opus",
      tags: [],
      updated_at: 1640995500,
    };

    trackStore.addTrack(scannedTrack);
    expect(get(trackStore).tracks).toEqual([scannedTrack, ...mockTracks]);
    expect(get(trackStore).currentTrackIndex).toBe(1);

    const updatedScannedTrack = {
      ...scannedTrack,
      title: "Updated Scanned Track",
    };
    trackStore.addTrack(updatedScannedTrack);

    const state = get(trackStore);
    expect(state.tracks).toHaveLength(4);
    expect(state.tracks[0]).toEqual(updatedScannedTrack);
    expect(state.currentTrackIndex).toBe(1);
  });

  it("should handle nextTrack in regular (non-shuffle) mode", () => {
    trackStore.setTracks(mockTracks);
    trackStore.setCurrentTrackIndex(0);

    trackStore.nextTrack();
    expect(get(trackStore).currentTrackIndex).toBe(1);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[1]);

    trackStore.setCurrentTrackIndex(2);

    trackStore.nextTrack();
    expect(get(trackStore).currentTrackIndex).toBe(0);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[0]);
  });

  it("should mark nextTrack as a play request when requested", () => {
    trackStore.setTracks(mockTracks);
    trackStore.setCurrentTrackIndex(0);

    trackStore.nextTrack(true);

    expect(get(trackStore).currentTrackIndex).toBe(1);
    expect(get(trackStore).playRequestId).toBe(1);
  });

  it("should handle previousTrack in regular (non-shuffle) mode", () => {
    trackStore.setTracks(mockTracks);
    trackStore.setCurrentTrackIndex(1);

    trackStore.previousTrack();
    expect(get(trackStore).currentTrackIndex).toBe(0);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[0]);

    trackStore.setCurrentTrackIndex(0);

    trackStore.previousTrack();
    expect(get(trackStore).currentTrackIndex).toBe(2);
    expect(get(trackStore).currentTrack).toEqual(mockTracks[2]);
  });

  it("should toggle shuffle state", () => {
    expect(get(trackStore).is_shuffle).toBe(false);
    trackStore.toggleShuffle();
    expect(get(trackStore).is_shuffle).toBe(true);
    trackStore.toggleShuffle();
    expect(get(trackStore).is_shuffle).toBe(false);
  });

  it("should set shuffle state", () => {
    trackStore.setShuffle(true);
    expect(get(trackStore).is_shuffle).toBe(true);
    trackStore.setShuffle(false);
    expect(get(trackStore).is_shuffle).toBe(false);
  });

  it("should set and clear artist filter", () => {
    trackStore.setArtistFilter("Test Artist 1");
    expect(get(trackStore).selectedArtist).toBe("Test Artist 1");

    trackStore.clearArtistFilter();
    expect(get(trackStore).selectedArtist).toBeNull();
  });

  it("counts alternate credits once and navigates them as one artist", () => {
    trackStore.setTracks([
      { ...mockTracks[0], artist: "Guest; Тату; Tatu" },
      mockTracks[1],
      { ...mockTracks[2], artist: "t.A.T.u." },
    ]);
    expect(get(artistCountsStore)).toEqual({
      Guest: 1,
      Тату: 2,
      "Test Artist 2": 1,
    });
    trackStore.setArtistFilter("T.A.T.U");
    trackStore.nextTrack();
    expect(get(trackStore).currentTrack?.artist).toBe("t.A.T.u.");
  });

  it("plays the queue before the next filtered song and resumes from the original song", () => {
    const tracks = mockTracks.map((track) => ({ ...track, artist: "A" }));
    const extra = { ...tracks[0], id: "4", artist: "B" };
    trackStore.setTracks([...tracks, extra]);
    trackStore.setArtistFilter("A");
    trackStore.enqueue("3", "last");
    trackStore.enqueue("4", "next");
    expect(get(trackStore).currentTrackId).toBe("1");
    for (const id of ["4", "3", "2"]) {
      expect(getNextTrackForPreload(get(trackStore))?.id).toBe(id);
      trackStore.nextTrack(true);
      expect(get(trackStore).currentTrackId).toBe(id);
    }
    expect(get(trackStore).queue).toEqual([]);
    expect(get(trackStore).playRequestId).toBe(3);
  });

  it("can start the queue when the first songs arrive after an empty scan", () => {
    trackStore.setTracks([]);
    trackStore.addTrack(mockTracks[0]);
    trackStore.addTrack(mockTracks[1]);
    trackStore.enqueue("1", "last");
    trackStore.nextTrack();
    expect(get(trackStore).currentTrack).toBe(mockTracks[0]);
    expect(get(trackStore).queue).toEqual([]);
  });

  it.each(["deletion", "refresh"])(
    "honors the queue when a %s removes the current track",
    (event) => {
      trackStore.setTracks(mockTracks);
      trackStore.enqueue("1", "last");
      trackStore.enqueue("3", "next");
      if (event === "deletion") trackStore.deleteTrack("1");
      else trackStore.setTracks(mockTracks.slice(1));
      expect(get(trackStore).currentTrackId).toBe("3");
      expect(get(trackStore).queue).toEqual([]);
      expect(getNextTrackForPreload(get(trackStore))).toBe(mockTracks[1]);
    },
  );

  it.each(["deletion", "refresh"])(
    "resumes the original order when a %s removes the playing queued song",
    (event) => {
      const extra = { ...mockTracks[0], id: "4" };
      trackStore.setTracks([...mockTracks, extra]);
      trackStore.enqueue("3", "next");
      trackStore.nextTrack(true);
      expect(get(trackStore).currentTrackId).toBe("3");

      if (event === "deletion") trackStore.deleteTrack("3");
      else trackStore.setTracks([mockTracks[0], mockTracks[1], extra]);
      expect(get(trackStore).currentTrackId).toBe("2");
      expect(getNextTrackForPreload(get(trackStore))).toBe(extra);
      trackStore.previousTrack();
      expect(get(trackStore).currentTrackId).toBe("1");
      expect(get(trackStore).queue).toEqual([]);
    },
  );

  it("finishes the queue before resuming the filtered order after deletion", () => {
    const last = { ...mockTracks[0], id: "4" };
    trackStore.setTracks([...mockTracks, last]);
    trackStore.setArtistFilter(last.artist);
    trackStore.enqueue("3", "next");
    trackStore.enqueue("2", "last");
    trackStore.nextTrack(true);
    trackStore.deleteTrack("3");
    expect(get(trackStore).currentTrackId).toBe("2");
    expect(getNextTrackForPreload(get(trackStore))).toBe(last);
    trackStore.nextTrack(true);
    expect(get(trackStore).currentTrackId).toBe("4");
  });

  it.each(["deletion", "refresh"])(
    "keeps forward shuffle history when a %s advances to a queued song",
    (event) => {
      trackStore.setTracks(mockTracks);
      trackStore.setShuffle(true);
      trackStore.enqueue("2", "next");
      trackStore.nextTrack();
      trackStore.previousTrack();
      trackStore.enqueue("3", "next");

      if (event === "deletion") trackStore.deleteTrack("1");
      else trackStore.setTracks(mockTracks.slice(1));

      expect(get(trackStore).currentTrackId).toBe("3");
      expect(getNextTrackForPreload(get(trackStore))).toBe(mockTracks[1]);
      trackStore.nextTrack();
      expect(get(trackStore).currentTrackId).toBe("2");
      trackStore.previousTrack();
      expect(get(trackStore).currentTrackId).toBe("3");
    },
  );

  it("inserts queued songs before forward shuffle history", () => {
    trackStore.setTracks(mockTracks);
    trackStore.setShuffle(true);
    trackStore.nextTrack();
    const next = get(trackStore).currentTrackId;
    trackStore.previousTrack();
    const queued = next === "2" ? "3" : "2";
    trackStore.enqueue(queued, "next");
    trackStore.nextTrack();
    expect(get(trackStore).currentTrackId).toBe(queued);
    trackStore.previousTrack();
    expect(get(trackStore).currentTrackId).toBe("1");
    trackStore.nextTrack();
    trackStore.nextTrack();
    expect(get(trackStore).currentTrackId).toBe(next);
  });

  it.each(["deletion", "refresh"])(
    "continues shuffled results when a %s removes the current song",
    (event) => {
      trackStore.setTracks(mockTracks);
      trackStore.shuffleResults("Track", [0, 1, 2]);
      const first = get(trackStore).currentTrackId;
      trackStore.nextTrack();
      const current = get(trackStore).currentTrack;
      if (!current) throw new Error("Missing shuffled track");
      const next = getNextTrackForPreload(get(trackStore));

      if (event === "deletion") trackStore.deleteTrack(current.id);
      else
        trackStore.setTracks(mockTracks.filter((track) => track !== current));
      expect(get(trackStore).currentTrack).toBe(next);
      trackStore.nextTrack();
      expect(get(trackStore).currentTrackId).toBe(first);
    },
  );

  it.each([false, true])(
    "keeps a shuffled result set independent of library shuffle (%s) and live edits",
    (shuffle) => {
      trackStore.setTracks(mockTracks);
      trackStore.setShuffle(shuffle);
      trackStore.shuffleResults("Song", [1, 2]);
      const first = get(trackStore).currentTrackId;
      const other = first === "2" ? "3" : "2";
      expect(["2", "3"]).toContain(first);
      trackStore.enqueue("1", "last");
      trackStore.nextTrack();
      expect(get(trackStore).currentTrackId).toBe("1");
      trackStore.updateTrack({ ...mockTracks[1], id: "edited" }, other);
      expect(getNextTrackForPreload(get(trackStore))?.id).toBe("edited");
      trackStore.nextTrack();
      expect(get(trackStore).currentTrackId).toBe("edited");
      trackStore.previousTrack();
      expect(get(trackStore).currentTrackId).toBe(first);
      trackStore.deleteTrack("edited");
      trackStore.nextTrack();
      expect(get(trackStore).currentTrackId).toBe(first);
      trackStore.stopSearchShuffle();
      expect(get(trackStore).is_shuffle).toBe(shuffle);
      trackStore.nextTrack();
      expect(get(trackStore).currentTrackId).toBe("1");
    },
  );

  it("should keep next and previous navigation inside selected artist", () => {
    const artistTracks: Track[] = [
      { ...mockTracks[0], artist: "Artist A" },
      { ...mockTracks[1], artist: "Artist B" },
      { ...mockTracks[2], artist: "Artist A; Artist C" },
    ];

    trackStore.setTracks(artistTracks);
    trackStore.setCurrentTrackIndex(0);
    trackStore.setArtistFilter("Artist A");

    trackStore.nextTrack();
    expect(get(trackStore).currentTrackIndex).toBe(2);
    expect(get(trackStore).currentTrack).toEqual(artistTracks[2]);

    trackStore.nextTrack();
    expect(get(trackStore).currentTrackIndex).toBe(0);
    expect(get(trackStore).currentTrack).toEqual(artistTracks[0]);

    trackStore.previousTrack();
    expect(get(trackStore).currentTrackIndex).toBe(2);
    expect(get(trackStore).currentTrack).toEqual(artistTracks[2]);

    const edited = { ...artistTracks[1], id: "new-id", artist: "Artist A" };
    trackStore.updateTrack(edited, artistTracks[1].id);
    trackStore.previousTrack();
    expect(get(trackStore).currentTrack).toBe(edited);
  });

  it("should keep shuffle navigation inside selected artist", () => {
    const artistTracks: Track[] = [
      { ...mockTracks[0], artist: "Artist A" },
      { ...mockTracks[1], artist: "Artist B" },
      { ...mockTracks[2], artist: "Artist A" },
    ];
    vi.spyOn(Math, "random").mockReturnValue(0);

    trackStore.setTracks(artistTracks);
    trackStore.setCurrentTrackIndex(0);
    trackStore.setArtistFilter("Artist A");
    trackStore.setShuffle(true);

    trackStore.nextTrack();
    expect(get(trackStore).currentTrackIndex).toBe(2);
    expect(get(trackStore).currentTrack).toEqual(artistTracks[2]);

    vi.restoreAllMocks();
  });

  it.each(["artist", "category"])(
    "keeps forward shuffle history when Previous extends the %s-filtered history",
    (filter) => {
      const tracks = mockTracks.map((track) => ({
        ...track,
        artist: "Artist A",
        tags: [{ name: "cover", display_name: "Cover" }],
      }));
      vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        trackStore.setTracks(tracks);
        if (filter === "artist") trackStore.setArtistFilter("Artist A");
        else trackStore.setCategoryFilter("cover");
        trackStore.setShuffle(true);
        trackStore.nextTrack();
        trackStore.nextTrack();
        const history = [...get(trackStore).playHistory];
        trackStore.previousTrack();
        trackStore.previousTrack();
        trackStore.previousTrack();
        expect(get(trackStore).playHistory).toEqual([tracks[2], ...history]);
        for (const track of history) {
          trackStore.nextTrack();
          expect(get(trackStore).currentTrack).toEqual(track);
        }
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  describe.each(["all", "artist", "category"])(
    "%s-filtered shuffle history deletion",
    (filter) => {
      beforeEach(() => {
        const tracks = mockTracks.map((track) => ({
          ...track,
          artist: "Artist A",
          tags: [{ name: "cover", display_name: "Cover" }],
        }));
        trackStore.setTracks(tracks);
        if (filter === "artist") trackStore.setArtistFilter("Artist A");
        if (filter === "category") trackStore.setCategoryFilter("cover");
        trackStore.setShuffle(true);
        vi.spyOn(Math, "random")
          .mockReturnValue(0)
          .mockReturnValueOnce(0)
          .mockReturnValueOnce(0)
          .mockReturnValueOnce(0.99);
        for (let step = 0; step < 5; step++) trackStore.nextTrack();
        expect(get(trackStore).playHistory.map((track) => track.id)).toEqual([
          "1",
          "2",
          "1",
          "3",
          "1",
          "2",
        ]);
      });

      afterEach(() => vi.restoreAllMocks());

      it("keeps the exact surviving occurrence after removing all earlier matches", () => {
        trackStore.deleteTrack("1");
        const state = get(trackStore);
        expect(state.playHistory.map((track) => track.id)).toEqual([
          "2",
          "3",
          "2",
        ]);
        expect(state.historyPosition).toBe(2);
        expect(state.currentTrack?.id).toBe("2");
        trackStore.previousTrack();
        expect(get(trackStore).currentTrack?.id).toBe("3");
        trackStore.previousTrack();
        expect(get(trackStore).currentTrack?.id).toBe("2");
        trackStore.nextTrack();
        expect(get(trackStore).currentTrack?.id).toBe("3");
        trackStore.nextTrack();
        expect(get(trackStore).currentTrack?.id).toBe("2");
        expect(get(trackStore).historyPosition).toBe(2);
      });

      it("adjusts only for removed entries before a surviving middle cursor", () => {
        trackStore.previousTrack();
        trackStore.previousTrack();
        trackStore.deleteTrack("1");
        expect(get(trackStore).currentTrack?.id).toBe("3");
        expect(get(trackStore).historyPosition).toBe(1);
        trackStore.nextTrack();
        expect(get(trackStore).currentTrack?.id).toBe("2");
        expect(get(trackStore).historyPosition).toBe(2);
      });

      it("does not shift the cursor for later removed entries", () => {
        for (let step = 0; step < 4; step++) trackStore.previousTrack();
        trackStore.deleteTrack("1");
        expect(get(trackStore).historyPosition).toBe(0);
        expect(get(trackStore).playHistory.map((track) => track.id)).toEqual([
          "2",
          "3",
          "2",
        ]);
        trackStore.nextTrack();
        expect(get(trackStore).currentTrack?.id).toBe("3");
      });

      it("aligns a deleted current entry with the replacement track in history", () => {
        trackStore.previousTrack();
        expect(get(trackStore).currentTrack?.id).toBe("1");
        trackStore.deleteTrack("1");
        const state = get(trackStore);
        expect(state.currentTrack?.id).toBe("2");
        expect(state.playHistory.map((track) => track.id)).toEqual([
          "2",
          "3",
          "2",
        ]);
        expect(state.historyPosition).toBe(0);
        expect(state.playHistory[state.historyPosition]).toEqual(
          state.currentTrack,
        );
        trackStore.nextTrack();
        expect(get(trackStore).currentTrack?.id).toBe("3");
      });
    },
  );

  it("adds an unvisited replacement to history when deleting the current track", () => {
    trackStore.setTracks(mockTracks);
    trackStore.setShuffle(true);
    trackStore.deleteTrack("1");
    const state = get(trackStore);
    expect(state.currentTrack).toEqual(mockTracks[1]);
    expect(state.playHistory).toEqual([mockTracks[1]]);
    expect(state.historyPosition).toBe(0);
    trackStore.nextTrack();
    expect(get(trackStore).currentTrack).toEqual(mockTracks[2]);
    expect(get(trackStore).playHistory).toEqual([mockTracks[1], mockTracks[2]]);
  });

  it("clears the history cursor when deleting the last track with repeated entries", () => {
    trackStore.setTracks([mockTracks[0]]);
    trackStore.setShuffle(true);
    trackStore.previousTrack();
    trackStore.previousTrack();
    trackStore.nextTrack();
    trackStore.nextTrack();
    expect(get(trackStore).historyPosition).toBe(2);
    trackStore.deleteTrack("1");
    const state = get(trackStore);
    expect(state.tracks).toEqual([]);
    expect(state.currentTrack).toBeNull();
    expect(state.currentTrackIndex).toBeNull();
    expect(state.playHistory).toEqual([]);
    expect(state.historyPosition).toBe(-1);
  });

  describe("shuffle mode navigation", () => {
    beforeEach(() => {
      trackStore.reset();
      trackStore.setTracks(mockTracks);
      trackStore.setCurrentTrackIndex(0);
      trackStore.setShuffle(true);
      vi.spyOn(Math, "random").mockReturnValue(0.5);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("should maintain consistent forward/backward navigation in shuffle mode", () => {
      // Start at track 0
      expect(get(trackStore).currentTrackIndex).toBe(0);
      expect(get(trackStore).playHistory).toEqual([mockTracks[0]]);
      expect(get(trackStore).historyPosition).toBe(0);

      // Go to next track (should be random)
      trackStore.nextTrack();
      const firstNextState = get(trackStore);
      const firstNextTrack = firstNextState.currentTrack;
      expect(firstNextState.playHistory.length).toBeGreaterThan(0);

      // Go back to previous track
      trackStore.previousTrack();
      const backState = get(trackStore);
      expect(backState.currentTrackIndex).toBe(0);
      expect(backState.currentTrack).toEqual(mockTracks[0]);

      // Go forward again - should return to the same track as before
      trackStore.nextTrack();
      const forwardAgainState = get(trackStore);
      expect(forwardAgainState.currentTrack).toEqual(firstNextTrack);
    });

    it("should update history position when manually selecting a track", () => {
      // Navigate to create some history
      trackStore.nextTrack();
      trackStore.previousTrack();

      const stateWithHistory = get(trackStore);
      expect(stateWithHistory.historyPosition).toBeGreaterThanOrEqual(0);

      // Manually play a track
      trackStore.playTrack(2);

      const stateAfterManualPlay = get(trackStore);
      expect(stateAfterManualPlay.currentTrackIndex).toBe(2);
      // History position should point to the newly added track
      expect(stateAfterManualPlay.historyPosition).toBe(
        stateAfterManualPlay.playHistory.length - 1,
      );
    });

    it("should generate new random track when at end of history", () => {
      // Go to next track twice to create some history
      trackStore.nextTrack();
      trackStore.nextTrack();

      const state = get(trackStore);
      expect(state.historyPosition).toBe(state.playHistory.length - 1);

      // Next track should be random since at end of history
      const currentTrackBefore = state.currentTrack;
      trackStore.nextTrack();

      const stateAfter = get(trackStore);
      expect(stateAfter.currentTrack).not.toEqual(currentTrackBefore);
      expect(stateAfter.playHistory.length).toBeGreaterThan(
        state.playHistory.length,
      );
    });

    it("should handle multiple back/forward operations correctly", () => {
      // Create a sequence: Track 0 -> Track A -> Track B
      trackStore.nextTrack(); // 0 -> A
      const trackA = get(trackStore).currentTrack;

      trackStore.nextTrack(); // A -> B
      const trackB = get(trackStore).currentTrack;

      // Go back twice: B -> A -> 0
      trackStore.previousTrack(); // B -> A
      expect(get(trackStore).currentTrack).toEqual(trackA);

      trackStore.previousTrack(); // A -> 0
      expect(get(trackStore).currentTrackIndex).toBe(0);

      // Go forward twice: 0 -> A -> B
      trackStore.nextTrack(); // 0 -> A
      expect(get(trackStore).currentTrack).toEqual(trackA);

      trackStore.nextTrack(); // A -> B
      expect(get(trackStore).currentTrack).toEqual(trackB);
    });

    it("should reset history position when tracks are updated", () => {
      // Create some history
      trackStore.nextTrack();
      trackStore.previousTrack();

      expect(get(trackStore).historyPosition).toBe(0);

      // Update tracks
      trackStore.setTracks([mockTracks[0], mockTracks[1]]);

      expect(get(trackStore).historyPosition).toBe(0);
    });

    it("should handle clicking back too much and maintain next history", () => {
      // Build up shuffle history: Track 0 -> A -> B -> C
      trackStore.nextTrack(); // 0 -> A
      const trackA = get(trackStore).currentTrack;

      trackStore.nextTrack(); // A -> B
      const trackB = get(trackStore).currentTrack;

      trackStore.nextTrack(); // B -> C
      const trackC = get(trackStore).currentTrack;

      // At this point: history = [Track0, TrackA, TrackB, TrackC], position = 3
      let state = get(trackStore);
      expect(state.playHistory.length).toBe(4);
      expect(state.historyPosition).toBe(3);
      expect(state.currentTrack).toEqual(trackC);

      // Go back multiple times
      trackStore.previousTrack(); // C -> B
      state = get(trackStore);
      expect(state.historyPosition).toBe(2);
      expect(state.currentTrack).toEqual(trackB);

      trackStore.previousTrack(); // B -> A
      state = get(trackStore);
      expect(state.historyPosition).toBe(1);
      expect(state.currentTrack).toEqual(trackA);

      trackStore.previousTrack(); // A -> Track0
      state = get(trackStore);
      expect(state.historyPosition).toBe(0);
      expect(state.currentTrack).toEqual(mockTracks[0]);

      // Try to go back again - should continue sequential navigation (Track0 -> Track2)
      trackStore.previousTrack(); // Track0 -> Track2 (wrap-around)
      state = get(trackStore);
      expect(state.historyPosition).toBe(0);
      expect(state.currentTrack).toEqual(mockTracks[2]); // Track 2 (wrapped around)

      // The history should now be extended with the new track
      expect(state.playHistory.length).toBe(5);
      expect(state.playHistory[0]).toEqual(mockTracks[2]); // New track at position 0
      expect(state.playHistory[1]).toEqual(mockTracks[0]); // Previous tracks shifted
      expect(state.playHistory[2]).toEqual(trackA);
      expect(state.playHistory[3]).toEqual(trackB);
      expect(state.playHistory[4]).toEqual(trackC);

      // Now going forward should work through the extended history
      trackStore.nextTrack(); // Track2 -> Track0
      state = get(trackStore);
      expect(state.historyPosition).toBe(1);
      expect(state.currentTrack).toEqual(mockTracks[0]);

      trackStore.nextTrack(); // Track0 -> A
      state = get(trackStore);
      expect(state.historyPosition).toBe(2);
      expect(state.currentTrack).toEqual(trackA);
    });

    it("should fall back to sequential previous when shuffle is on but no history exists", () => {
      // Reset to have no history
      trackStore.reset();
      trackStore.setTracks(mockTracks); // This will auto-select track 0
      trackStore.setCurrentTrackIndex(1); // Change to track 1
      trackStore.setShuffle(true);

      // At this point: currentTrackIndex = 1, playHistory should contain only track 1 (auto-selected track 0 was replaced)
      let state = get(trackStore);
      expect(state.currentTrackIndex).toBe(1);
      expect(state.playHistory).toEqual([mockTracks[1]]); // Only the manually selected track 1
      expect(state.historyPosition).toBe(0); // Pointing to track 1 at position 0

      // Press previous - should go to track 0 (sequential previous)
      trackStore.previousTrack();
      state = get(trackStore);
      expect(state.currentTrackIndex).toBe(0);
      expect(state.currentTrack).toEqual(mockTracks[0]);
      // History should be minimal 2-track: [previousTrack, originalTrack]
      expect(state.playHistory).toEqual([mockTracks[0], mockTracks[1]]);
      expect(state.historyPosition).toBe(0); // Point to the previous track
    });

    it("should fall back to sequential previous when shuffle is on and at track 0", () => {
      // Reset to have no history
      trackStore.reset();
      trackStore.setTracks(mockTracks); // This will auto-select track 0
      trackStore.setShuffle(true);

      // Press previous - should wrap to last track (track 2)
      trackStore.previousTrack();
      const state = get(trackStore);
      expect(state.currentTrackIndex).toBe(2);
      expect(state.currentTrack).toEqual(mockTracks[2]);
      // History should be minimal 2-track: [previousTrack, originalTrack]
      expect(state.playHistory).toEqual([mockTracks[2], mockTracks[0]]);
      expect(state.historyPosition).toBe(0); // Point to the previous track
    });

    it("should allow returning to original track after fallback previous", () => {
      // Reset to have no history
      trackStore.reset();
      trackStore.setTracks(mockTracks); // This will auto-select track 0
      trackStore.setCurrentTrackIndex(1); // Change to track 1
      trackStore.setShuffle(true);

      // Press previous - creates minimal history [track0, track1], position 0
      trackStore.previousTrack();
      let state = get(trackStore);
      expect(state.currentTrackIndex).toBe(0);
      expect(state.playHistory).toEqual([mockTracks[0], mockTracks[1]]);
      expect(state.historyPosition).toBe(0);

      // Press next - should return to original track 1
      trackStore.nextTrack();
      state = get(trackStore);
      expect(state.currentTrackIndex).toBe(1);
      expect(state.currentTrack).toEqual(mockTracks[1]);
      expect(state.playHistory).toEqual([mockTracks[0], mockTracks[1]]);
      expect(state.historyPosition).toBe(1); // Now pointing to track 1
    });

    it("should allow continued backward navigation after initial fallback", () => {
      // Start at track 1 - simpler test case
      trackStore.reset();
      trackStore.setTracks(mockTracks); // Auto-selects track 0
      trackStore.setCurrentTrackIndex(1); // Set to track 1
      trackStore.setShuffle(true);

      // First previous: Track 1 → Track 0 (creates minimal history)
      trackStore.previousTrack();
      let state = get(trackStore);
      expect(state.currentTrackIndex).toBe(0);
      expect(state.playHistory).toEqual([mockTracks[0], mockTracks[1]]);
      expect(state.historyPosition).toBe(0);

      // Second previous: Track 0 → Track 2 (wrap-around, extends history)
      trackStore.previousTrack();
      state = get(trackStore);
      expect(state.currentTrackIndex).toBe(2);
      expect(state.playHistory).toEqual([
        mockTracks[2],
        mockTracks[0],
        mockTracks[1],
      ]);
      expect(state.historyPosition).toBe(0);

      // Third previous: Track 2 → Track 1 (extends history)
      trackStore.previousTrack();
      state = get(trackStore);
      expect(state.currentTrackIndex).toBe(1);
      expect(state.playHistory).toEqual([
        mockTracks[1],
        mockTracks[2],
        mockTracks[0],
        mockTracks[1],
      ]);
      expect(state.historyPosition).toBe(0);
    });

    it("should navigate forward through accumulated history after multiple backward steps", () => {
      // Start at track 1 and go backward multiple times
      trackStore.reset();
      trackStore.setTracks(mockTracks); // Auto-selects track 0
      trackStore.setCurrentTrackIndex(1); // Set to track 1
      trackStore.setShuffle(true);

      // Go backward: Track 1 → Track 0 → Track 2
      trackStore.previousTrack(); // 1 → 0
      trackStore.previousTrack(); // 0 → 2

      let state = get(trackStore);
      expect(state.currentTrackIndex).toBe(2);
      expect(state.playHistory).toEqual([
        mockTracks[2],
        mockTracks[0],
        mockTracks[1],
      ]);
      expect(state.historyPosition).toBe(0);

      // Go forward: Track 2 → Track 0
      trackStore.nextTrack();
      state = get(trackStore);
      expect(state.currentTrackIndex).toBe(0);
      expect(state.historyPosition).toBe(1);

      // Go forward: Track 0 → Track 1
      trackStore.nextTrack();
      state = get(trackStore);
      expect(state.currentTrackIndex).toBe(1);
      expect(state.historyPosition).toBe(2);
    });
  });

  describe("Shuffle mode history clearing", () => {
    beforeEach(() => {
      trackStore.reset();
      trackStore.setTracks(mockTracks);
    });

    it("returns to the song that was playing when shuffle was enabled", () => {
      trackStore.nextTrack();
      expect(get(trackStore).currentTrack).toBe(mockTracks[1]);
      trackStore.toggleShuffle();
      trackStore.nextTrack();
      trackStore.previousTrack();
      expect(get(trackStore).currentTrack).toBe(mockTracks[1]);
    });

    it("should clear history when disabling shuffle via toggleShuffle", () => {
      // Enable shuffle and build some history
      trackStore.setShuffle(true);
      trackStore.nextTrack(); // This will add tracks to history
      trackStore.nextTrack();

      let state = get(trackStore);
      expect(state.is_shuffle).toBe(true);
      expect(state.playHistory.length).toBeGreaterThan(1);

      // Disable shuffle - should clear history
      trackStore.toggleShuffle();
      state = get(trackStore);
      expect(state.is_shuffle).toBe(false);
      expect(state.playHistory).toEqual([state.currentTrack]);
      expect(state.historyPosition).toBe(0);
    });

    it("should clear history when disabling shuffle via setShuffle", () => {
      // Enable shuffle and build some history
      trackStore.setShuffle(true);
      trackStore.nextTrack();
      trackStore.nextTrack();

      let state = get(trackStore);
      expect(state.is_shuffle).toBe(true);
      expect(state.playHistory.length).toBeGreaterThan(1);

      // Disable shuffle - should clear history
      trackStore.setShuffle(false);
      state = get(trackStore);
      expect(state.is_shuffle).toBe(false);
      expect(state.playHistory).toEqual([state.currentTrack]);
      expect(state.historyPosition).toBe(0);
    });

    it("should not clear history when enabling shuffle", () => {
      // Start with shuffle disabled and some manual history
      trackStore.playTrack(1);
      trackStore.playTrack(2);

      let state = get(trackStore);
      expect(state.is_shuffle).toBe(false);
      const originalHistory = [...state.playHistory];

      // Enable shuffle - should preserve history
      trackStore.setShuffle(true);
      state = get(trackStore);
      expect(state.is_shuffle).toBe(true);
      expect(state.playHistory).toEqual(originalHistory);
    });

    it("should not clear history when toggling shuffle from false to true", () => {
      // Start with shuffle disabled and some manual history
      trackStore.playTrack(1);
      trackStore.playTrack(2);

      let state = get(trackStore);
      expect(state.is_shuffle).toBe(false);
      const originalHistory = [...state.playHistory];

      // Toggle shuffle on - should preserve history
      trackStore.toggleShuffle();
      state = get(trackStore);
      expect(state.is_shuffle).toBe(true);
      expect(state.playHistory).toEqual(originalHistory);
    });
  });

  describe("Manual track selection behavior", () => {
    beforeEach(() => {
      trackStore.reset();
      trackStore.setTracks(mockTracks);
    });

    it("should reset history when manually selecting a different track", () => {
      // Initial state: Track 0 is auto-selected
      let state = get(trackStore);
      expect(state.currentTrackIndex).toBe(0);
      expect(state.playHistory).toEqual([mockTracks[0]]);
      expect(state.historyPosition).toBe(0);

      // User manually selects Track 1 - should reset history
      trackStore.playTrack(1);
      state = get(trackStore);

      expect(state.currentTrackIndex).toBe(1);
      expect(state.currentTrack).toEqual(mockTracks[1]);
      expect(state.playHistory).toEqual([mockTracks[1]]); // History reset to only new track
      expect(state.historyPosition).toBe(0);
    });

    it("should handle multiple manual track selections correctly", () => {
      // Start with Track 0
      let state = get(trackStore);
      expect(state.playHistory).toEqual([mockTracks[0]]);

      // Select Track 1 - resets history
      trackStore.playTrack(1);
      state = get(trackStore);
      expect(state.playHistory).toEqual([mockTracks[1]]);

      // Select Track 2 - resets history again
      trackStore.playTrack(2);
      state = get(trackStore);
      expect(state.playHistory).toEqual([mockTracks[2]]);
      expect(state.historyPosition).toBe(0);
    });
  });
});
