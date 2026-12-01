import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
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
