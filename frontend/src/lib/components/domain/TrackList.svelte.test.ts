import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/svelte";
import { tick } from "svelte";
import { get } from "svelte/store";
import type { Track } from "$lib/types";
import { trackStore } from "$lib/stores/trackStore";
import TrackList from "./TrackList.svelte";
import LibrarySearch from "./LibrarySearch.svelte";
import { searchText } from "$lib/trackSearch";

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
  searchText.set("");
  scrollIntoView.mockClear();
});

describe("TrackList", () => {
  it("only shows the empty state after loading finishes", async () => {
    render(TrackList);
    const list = screen.getByTestId("track-list");
    expect(list).toHaveAttribute("aria-busy", "true");
    expect(
      screen.getByRole("status", { name: "Loading tracks" }),
    ).toBeVisible();
    expect(screen.queryByText(/No tracks available/)).not.toBeInTheDocument();
    trackStore.setTracks([]);
    await tick();
    expect(list).toHaveAttribute("aria-busy", "false");
    expect(screen.getByText(/No tracks available/)).toBeVisible();
  });

  it("plays the right library track from a category and returns to all songs", async () => {
    const tags = [{ name: "cover", display_name: "Cover" }];
    trackStore.setTracks([
      track,
      { ...track, id: "2", title: "Two", tags },
      { ...track, id: "3", title: "Three" },
      { ...track, id: "4", title: "Four", tags },
    ]);
    render(TrackList);
    await fireEvent.click(
      screen.getAllByRole("button", { name: "Show Cover songs" })[0],
    );
    expect(screen.getByText("2 songs")).toBeVisible();
    expect(screen.getAllByTestId("track-item")).toHaveLength(2);
    await fireEvent.click(screen.getByRole("button", { name: "Play Four" }));
    expect(get(trackStore).currentTrackId).toBe("4");
    await fireEvent.click(
      screen.getByRole("button", { name: "Back to all songs" }),
    );
    expect(screen.getAllByTestId("track-item")).toHaveLength(4);
  });

  it("queues a song from the row without playing it or stealing button keys", async () => {
    trackStore.setTracks([track, { ...track, id: "2" }]);
    render(TrackList);
    const second = within(screen.getAllByTestId("track-item")[1]);
    const add = second.getByRole("button", { name: "Add to queue" });
    expect(await fireEvent.keyDown(add, { key: " ", code: "Space" })).toBe(
      true,
    );
    await fireEvent.click(add);
    expect(get(trackStore).queue[0].id).toBe("2");
    expect(get(trackStore).currentTrackId).toBe(track.id);
  });

  it("finds wrong-layout titles and artists in both directions and keeps literal matches", async () => {
    using scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    trackStore.setTracks([
      { ...track, artist: "Каста" },
      { ...track, id: "2", title: "rfcnf" },
      { ...track, id: "3", title: "Hello" },
    ]);
    render(TrackList);
    render(LibrarySearch);
    const [artist, literal, title] = screen.getAllByTestId("track-item");
    const input = screen.getByRole("searchbox");
    await fireEvent.input(input, { target: { value: "RFCNF" } });
    expect(artist).toBeVisible();
    expect(literal).toBeVisible();
    expect(title).not.toBeVisible();
    await fireEvent.input(input, { target: { value: "руддщ" } });
    expect(title).toBeVisible();
    expect(artist).not.toBeVisible();
    trackStore.deleteTrack("1");
    await tick();
    expect(title).toBeVisible();
    trackStore.updateTrack({ ...track, id: "3", title: "Goodbye" });
    await tick();
    expect(title).not.toBeVisible();
    expect(screen.getByText("No matching songs.")).toBeVisible();
    expect(scroll).toHaveBeenCalled();
  });

  it("finds new matches when typing completes an alias or changes keyboard layout", async () => {
    trackStore.setTracks([
      { ...track, artist: "Тату" },
      { ...track, id: "2", title: "/z" },
    ]);
    render(TrackList);
    const [artist, title] = screen.getAllByTestId("track-item");
    searchText.set("t a t");
    await tick();
    expect(artist).not.toBeVisible();
    searchText.set("t a t u");
    await tick();
    expect(artist).toBeVisible();
    searchText.set(".");
    await tick();
    expect(title).not.toBeVisible();
    searchText.set(".я");
    await tick();
    expect(title).toBeVisible();
  });

  it("restores excluded matches after clearing a filter and shortening the query", async () => {
    trackStore.setTracks([
      { ...track, title: "Sunrise" },
      { ...track, id: "2", title: "Sunset", artist: "Other" },
    ]);
    render(TrackList);
    searchText.set("sun");
    await tick();
    trackStore.setArtistFilter("Artist");
    await tick();
    expect(screen.queryByText("Sunset")).not.toBeInTheDocument();
    trackStore.clearArtistFilter();
    await tick();
    expect(screen.getByText("Sunset")).toBeVisible();
    searchText.set("sunr");
    await tick();
    expect(screen.getByText("Sunset")).not.toBeVisible();
    searchText.set("sun");
    await tick();
    expect(screen.getByText("Sunset")).toBeVisible();
  });

  it("shuffles only matching aliases even after the search is cleared", async () => {
    using scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    trackStore.setTracks([
      track,
      { ...track, id: "2", artist: "Тату" },
      { ...track, id: "3", artist: "Guest; t.A.T.u." },
    ]);
    render(TrackList);
    render(LibrarySearch);
    const input = screen.getByRole("searchbox");
    await fireEvent.input(input, { target: { value: "tatu" } });
    await fireEvent.click(
      screen.getByRole("button", { name: "Shuffle results" }),
    );
    await fireEvent.keyDown(input, { key: "Escape" });
    expect(scroll).toHaveBeenLastCalledWith({ top: 0 });
    const first = get(trackStore).currentTrackId;
    trackStore.nextTrack();
    expect(new Set([first, get(trackStore).currentTrackId])).toEqual(
      new Set(["2", "3"]),
    );
    await fireEvent.click(screen.getByRole("button", { name: "End shuffle" }));
    expect(get(trackStore).searchShuffle).toBeNull();
  });

  it("moves keyboard focus between search and visible songs", async () => {
    using scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    trackStore.setTracks([
      track,
      { ...track, id: "2", title: "Hidden" },
      { ...track, id: "3", title: "Song two" },
    ]);
    render(TrackList);
    render(LibrarySearch);
    const input = screen.getByRole("searchbox");
    await fireEvent.keyDown(window, { code: "Slash" });
    expect(input).toHaveFocus();
    await fireEvent.input(input, { target: { value: "song" } });
    expect(scroll).toHaveBeenCalled();
    await fireEvent.keyDown(input, { key: "ArrowDown" });
    const [first, last] = screen.getAllByRole("button", { name: /^Play Song/ });
    expect(first).toHaveFocus();
    await fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(input).toHaveFocus();
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(first).toHaveFocus();
    await fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(last).toHaveFocus();
    await fireEvent.click(last);
    expect(get(trackStore).currentTrackId).toBe("3");
  });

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
    render(LibrarySearch);
    const input = screen.getByRole("searchbox");
    const before = get(trackStore).currentTrack;
    await fireEvent.input(input, { target: { value: "  maLO " } });
    const matches = screen.getAllByRole("button", { name: /Malo/ });
    expect(
      matches.map((button) => button.closest('[role="group"]')?.id),
    ).toEqual(["track-item-3", "track-item-4"]);
    expect(get(trackStore).currentTrack).toBe(before);
    await fireEvent.click(matches[1]);
    expect(get(trackStore).currentTrack?.id).toBe("4");
    expect(scroll).toHaveBeenCalledWith({ top: 0 });
  });

  it("restores the original position after refining and clearing an artist search", async () => {
    using scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    using position = vi.spyOn(window, "scrollY", "get").mockReturnValue(720);
    trackStore.setTracks([track, { ...track, id: "2", artist: "Дора" }]);
    render(TrackList);
    render(LibrarySearch);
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
    const play = within(second).getByRole("button", { name: "Play Song" });
    play.focus();

    trackStore.playTrack(1);
    await tick();

    const rows = screen.getAllByTestId("track-item");
    expect(rows[0]).toBe(first);
    expect(rows[1]).toBe(second);
    expect(second).toContainElement(
      screen.getByTestId("track-progress-slider"),
    );
    expect(play).toHaveFocus();
  });
});
