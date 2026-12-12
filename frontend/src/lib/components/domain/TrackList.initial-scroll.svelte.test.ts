import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { get } from "svelte/store";
import type { Track } from "$lib/types";
import { trackStore } from "$lib/stores/trackStore";
import TrackList from "./TrackList.svelte";

const track: Track = {
  id: "1",
  title: "Song",
  artist: "Artist",
  duration: 180,
  filename: "song.mp3",
  has_cover: false,
  cover_small_url: null,
  cover_original_url: null,
  opus_url: "/song.opus",
  tags: [],
  updated_at: 1,
};
const scrollIntoView = vi.fn();
const originalScrollIntoView = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "scrollIntoView",
);

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  });
});

afterAll(() => {
  if (originalScrollIntoView) {
    Object.defineProperty(
      HTMLElement.prototype,
      "scrollIntoView",
      originalScrollIntoView,
    );
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});

beforeEach(() => {
  trackStore.reset();
  scrollIntoView.mockClear();
});

describe("TrackList", () => {
  it("searches within the current filter and plays the chosen library track", async () => {
    using scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    trackStore.setTracks([
      track,
      { ...track, id: "2", title: "Malo", artist: "Other" },
      { ...track, id: "3", title: "Malo" },
      { ...track, id: "4", title: "Malo (Live)" },
    ]);
    trackStore.setArtistFilter(track.artist);
    render(TrackList);
    const input = screen.getByRole("searchbox");
    const before = get(trackStore).currentTrack;
    await fireEvent.input(input, { target: { value: "  maLO " } });
    const matches = screen.getAllByRole("button", { name: /Malo/ });
    expect(matches.map((row) => row.id)).toEqual([
      "track-item-3",
      "track-item-4",
    ]);
    expect(get(trackStore).currentTrack).toBe(before);
    await fireEvent.keyDown(matches[1], { key: "Enter" });
    expect(get(trackStore).currentTrack?.id).toBe("4");
    expect(scroll).toHaveBeenCalledWith({ top: 0 });
  });

  it("restores the original position after refining and clearing an artist search", async () => {
    using scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    using position = vi.spyOn(window, "scrollY", "get").mockReturnValue(720);
    trackStore.setTracks([track, { ...track, id: "2", artist: "Дора" }]);
    render(TrackList);
    const [first, second] = screen.getAllByTestId("track-item");
    const input = screen.getByRole("searchbox");
    await fireEvent.input(input, { target: { value: "дор" } });
    expect(first).not.toBeVisible();
    expect(second).toBeVisible();
    position.mockReturnValue(0);
    await fireEvent.input(input, { target: { value: "дорz" } });
    expect(screen.getByText("No matching songs.")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(first).toBeVisible();
    expect(second).toBeVisible();
    expect(scroll).toHaveBeenLastCalledWith({ top: 720 });
    expect(input).toHaveFocus();
  });

  it("scrolls to the restored track after the library loads", async () => {
    render(TrackList);
    trackStore.setTracks([track, { ...track, id: "2" }]);
    trackStore.setCurrentTrackIndex(1);

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
    expect(scrollIntoView.mock.contexts[0]).toBe(
      document.getElementById("track-item-2"),
    );
  });

  it("does not scroll when the first track is selected after an empty library loads", async () => {
    render(TrackList);
    trackStore.setTracks([]);
    await tick();
    trackStore.addTrack(track);
    await tick();
    trackStore.playTrack(0);

    await waitFor(() =>
      expect(screen.getByTestId("track-progress-slider")).toBeTruthy(),
    );
    await tick();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("moves playback controls without replacing the track rows", async () => {
    trackStore.setTracks([track, { ...track, id: "2" }]);
    render(TrackList);
    const [first, second] = screen.getAllByTestId("track-item");
    expect(first).toContainElement(screen.getByTestId("track-progress-slider"));
    second.focus();

    trackStore.playTrack(1);
    await tick();

    const rows = screen.getAllByTestId("track-item");
    expect(rows[0]).toBe(first);
    expect(rows[1]).toBe(second);
    expect(second).toContainElement(
      screen.getByTestId("track-progress-slider"),
    );
    expect(second).toHaveFocus();
  });
});
