import { afterEach, expect, it, vi } from "vitest";
import { get } from "svelte/store";
import { toast } from "svelte-sonner";
import { handleMusEvent, initEventHandlerService } from "./eventHandlerService";
import { artistCountsStore, trackStore } from "$lib/stores/trackStore";
import { libraryIndexes } from "$lib/trackSearch";
import { downloadStore } from "$lib/stores/downloadStore";
import { ytDlpVersionStore } from "$lib/stores/systemStore";
import type { Track } from "$lib/types";

vi.mock("svelte-sonner", () => ({
  toast: { success: vi.fn(), info: vi.fn() },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  trackStore.reset();
  downloadStore.reset();
  ytDlpVersionStore.set(null);
});

const track: Track = {
  id: "existing",
  title: "Song",
  artist: "Artist",
  duration: 120,
  filename: "song.mp3",
  has_cover: false,
  updated_at: 1,
  cover_small_url: null,
  cover_original_url: null,
  opus_url: "/api/v1/tracks/existing/opus-96k-v1.opus",
  tags: [],
};

function dispatch(
  action_key: string,
  action_payload: Record<string, unknown> | null = null,
) {
  handleMusEvent({
    action_key,
    action_payload,
    message_to_show: null,
    message_level: null,
  });
}

it("applies library events in order without fetching the library", () => {
  vi.stubGlobal("fetch", vi.fn());
  dispatch("track_added", { ...track });
  dispatch("track_updated", { ...track, title: "Edited" });
  dispatch("track_added");
  dispatch("track_deleted", { id: 1 });
  expect(get(trackStore).tracks).toEqual([{ ...track, title: "Edited" }]);
  dispatch("track_deleted", { id: track.id });
  expect(get(trackStore).tracks).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it("publishes a scan burst once, replacing duplicates at their first position", () => {
  vi.useFakeTimers();
  trackStore.setTracks([track]);
  trackStore.enqueue(track.id, "last");
  trackStore.setArtistFilter("Tatu");
  const updated = { ...track, artist: "t.A.T.u." };
  const counts = vi.fn();
  const unsubscribe = artistCountsStore.subscribe(counts);
  try {
    counts.mockClear();
    dispatch("track_added", { ...track, id: "first" });
    vi.advanceTimersByTime(10);
    dispatch("track_added", { ...track, id: "second" });
    dispatch("track_added", { ...track, id: "first", artist: "Tatu; Тату" });
    dispatch("track_added", updated);
    vi.advanceTimersByTime(10);

    expect(get(trackStore)).toMatchObject({
      tracks: [
        { id: "second" },
        { id: "first", artist: "Tatu; Тату" },
        updated,
      ],
      currentTrack: updated,
      currentTrackIndex: 2,
      queue: [updated],
      playHistory: [updated],
    });
    expect(counts).toHaveBeenCalledExactlyOnceWith({ Artist: 1, Тату: 2 });
    expect(get(libraryIndexes)).toEqual([1, 2]);
  } finally {
    unsubscribe();
  }
});

it("publishes a full batch even if the timer is throttled", () => {
  vi.useFakeTimers();
  trackStore.setTracks([]);
  for (let i = 0; i < 100; i++) {
    dispatch("track_added", { ...track, id: String(i) });
  }
  expect(get(trackStore).tracks).toHaveLength(100);
  dispatch("track_added", { ...track, id: "100" });
  vi.runAllTimers();
  expect(get(trackStore).tracks.map(({ id }) => id)).toEqual(
    Array.from({ length: 101 }, (_, i) => String(100 - i)),
  );
});

it("applies additions before edits and deletes without selecting a track", () => {
  vi.useFakeTimers();
  trackStore.setTracks([]);
  dispatch("track_added", { ...track });
  dispatch("track_updated", { ...track, id: "edited", previous_id: track.id });
  dispatch("track_added", { ...track, id: "temporary" });
  dispatch("track_deleted", { id: "temporary" });
  vi.runAllTimers();
  expect(get(trackStore)).toMatchObject({
    tracks: [{ id: "edited" }],
    currentTrack: null,
    playHistory: [],
  });
});

it("invalidates an older refresh before the scan timer and respects the retry", async () => {
  vi.useFakeTimers();
  trackStore.setTracks([track]);
  const added = { ...track, id: "added" };
  const fresh = { ...added, title: "Latest" };
  const retry = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json([]))
      .mockReturnValueOnce(retry.promise),
  );
  dispatch("download_completed");
  dispatch("track_added", added);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(get(trackStore).tracks).toEqual([added, track]);
  retry.resolve(Response.json([fresh, track]));
  await vi.runAllTimersAsync();
  expect(get(trackStore).tracks).toEqual([fresh, track]);
  expect(get(trackStore).currentTrack).toEqual(track);
});

it("reports system updates and defaults unclassified messages to info", () => {
  handleMusEvent({
    action_key: "yt_dlp_updated",
    action_payload: { yt_dlp_version: "2026.07.04.221833" },
    message_to_show: "Updated",
    message_level: "success",
  });
  expect(get(ytDlpVersionStore)).toBe("2026.07.04.221833");
  expect(toast.success).toHaveBeenCalledWith("Updated");
  handleMusEvent({
    action_key: null,
    action_payload: null,
    message_to_show: "Ready",
    message_level: null,
  });
  expect(toast.info).toHaveBeenCalledWith("Ready");
});

it("reports download failures and clears the error on retry", () => {
  dispatch("download_started");
  dispatch("download_failed", { error: "Unavailable" });
  expect(get(downloadStore)).toMatchObject({
    state: "failed",
    error: "Unavailable",
  });
  dispatch("download_started");
  expect(get(downloadStore)).toMatchObject({
    state: "downloading",
    error: null,
  });
});

function stubEventSource() {
  const source = { onopen: () => {}, close: vi.fn() };
  vi.stubGlobal(
    "EventSource",
    vi.fn(function () {
      return source;
    }),
  );
  vi.spyOn(console, "info").mockImplementation(() => {});
  return source;
}

it("recovers missed changes on first open and after overlapping reconnects", async () => {
  vi.useFakeTimers();
  const source = stubEventSource();
  trackStore.setTracks([track]);
  const missed = { ...track, id: "missed" };
  const edited = { ...missed, title: "Changed while disconnected" };
  const stale = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json([missed, track]))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(Response.json([edited, track])),
  );
  const disconnect = initEventHandlerService();
  try {
    source.onopen();
    await vi.advanceTimersByTimeAsync(0);
    expect(get(trackStore).tracks).toEqual([missed, track]);
    trackStore.enqueue(missed.id, "last");
    source.onopen();
    source.onopen();
    stale.resolve(Response.json([]));
    await vi.advanceTimersByTimeAsync(0);
    expect(get(trackStore).queue).toEqual([edited]);
    expect(get(trackStore).currentTrack).toBe(track);
  } finally {
    disconnect();
  }
});

it("restores selection on revalidation after a missed deletion cleared it", async () => {
  vi.useFakeTimers();
  const source = stubEventSource();
  const remaining = { ...track, id: "remaining", filename: "remaining.mp3" };
  trackStore.setTracks([track, remaining]);
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json([remaining], { headers: { ETag: '"after-delete"' } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 304 })),
  );
  const disconnect = initEventHandlerService();
  try {
    source.onopen();
    await vi.advanceTimersByTimeAsync(0);
    expect(get(trackStore).currentTrack).toBeNull();
    source.onopen();
    await vi.advanceTimersByTimeAsync(0);
    expect(get(trackStore).currentTrack).toEqual(remaining);
  } finally {
    disconnect();
  }
});

it("keeps IDs unique when an edit reuses the ID of a track deleted while offline", async () => {
  vi.useFakeTimers();
  const source = stubEventSource();
  const edited = {
    ...track,
    id: "edited",
    title: "Edited",
    opus_url: "/edited.opus",
  };
  const removed = { ...edited, filename: "removed.mp3" };
  const other = { ...track, id: "other", filename: "other.mp3" };
  trackStore.setTracks([track, removed, other]);
  vi.spyOn(Math, "random").mockReturnValue(0.99);
  trackStore.shuffleResults("Artist", [0, 1, 2]);
  trackStore.enqueue(track.id, "next");
  const stale = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(Response.json([edited, other])),
  );
  const disconnect = initEventHandlerService();
  try {
    source.onopen();
    dispatch("track_updated", { ...edited, previous_id: track.id });
    expect(get(trackStore).tracks.map(({ id }) => id)).toEqual([
      edited.id,
      other.id,
    ]);
    stale.resolve(Response.json([track, other]));
    await vi.advanceTimersByTimeAsync(0);
    expect(get(trackStore)).toMatchObject({
      tracks: [edited, other],
      currentTrack: edited,
      queue: [edited],
    });
    trackStore.clearQueue();
    trackStore.nextTrack();
    expect(get(trackStore).currentTrack).toEqual(other);
  } finally {
    disconnect();
  }
});

it("validates only the applied snapshot across reconnects and concurrent events", async () => {
  vi.useFakeTimers();
  const source = stubEventSource();
  const first = { ...track, id: "first" };
  const deleted = { ...track, id: "deleted" };
  const edited = { ...track, title: "Edited" };
  const added = { ...track, id: "added" };
  const snapshot = (tracks: Track[], etag: string) =>
    Response.json(tracks, { headers: { ETag: etag } });
  const stale = Promise.withResolvers<Response>();
  const unchanged = Promise.withResolvers<Response>();
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(snapshot([track, first, deleted], '"a"'))
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(snapshot([first, edited], '"b"'))
    .mockReturnValueOnce(unchanged.promise)
    .mockResolvedValueOnce(snapshot([added, edited], '"c"'));
  vi.stubGlobal("fetch", request);
  const disconnect = initEventHandlerService();
  try {
    source.onopen();
    await vi.advanceTimersByTimeAsync(0);
    trackStore.enqueue(first.id, "next");
    source.onopen();
    source.onopen();
    stale.resolve(snapshot([], '"discarded"'));
    await vi.advanceTimersByTimeAsync(0);
    expect(get(trackStore)).toMatchObject({
      tracks: [first, edited],
      currentTrack: edited,
      queue: [first],
    });
    source.onopen();
    dispatch("track_added", added);
    dispatch("track_deleted", { id: first.id });
    unchanged.resolve(new Response(null, { status: 304 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(get(trackStore)).toMatchObject({
      tracks: [added, edited],
      currentTrack: edited,
      queue: [],
    });
    expect(
      request.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get("If-None-Match"),
      ),
    ).toEqual([null, '"a"', '"a"', '"b"', null]);
  } finally {
    disconnect();
  }
});

it("refreshes on connection and ignores responses after disconnect", async () => {
  const source = stubEventSource();
  const late = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json([track]))
      .mockReturnValueOnce(late.promise),
  );
  const disconnect = initEventHandlerService();
  source.onopen();
  await vi.waitFor(() => expect(get(trackStore).currentTrack).toEqual(track));
  dispatch("download_started");
  vi.useFakeTimers();
  const added = { ...track, id: "added" };
  dispatch("track_added", added);
  source.onopen();
  expect(get(trackStore).tracks).toEqual([added, track]);
  expect(get(downloadStore).state).toBe("idle");
  const last = { ...track, id: "last" };
  dispatch("track_added", last);
  disconnect();
  expect(get(trackStore).tracks).toEqual([last, added, track]);
  expect(vi.getTimerCount()).toBe(0);
  late.resolve(Response.json([]));
  await vi.runAllTimersAsync();
  expect(source.close).toHaveBeenCalledOnce();
  expect(get(trackStore).tracks).toEqual([last, added, track]);
  expect(get(trackStore).currentTrack).toEqual(track);
});

it("preserves playback and queue when a download refresh predates an edit", async () => {
  const edited = { ...track, id: "edited", opus_url: "/edited.opus" };
  const download = { ...track, id: "downloaded" };
  trackStore.setTracks([track]);
  trackStore.enqueue(track.id, "next");
  const stale = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(Response.json([download, edited])),
  );
  dispatch("download_completed");
  dispatch("track_updated", { ...edited, previous_id: track.id });
  stale.resolve(Response.json([download, track]));
  await vi.waitFor(() => expect(get(trackStore).tracks).toHaveLength(2));
  expect(get(downloadStore).state).toBe("completed");
  expect(get(trackStore).currentTrackId).toBe(edited.id);
  expect(get(trackStore).queueIds).toEqual([edited.id]);
});

it("keeps the loaded library when an event-triggered refresh fails", async () => {
  trackStore.setTracks([track]);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const response = new Response(
    JSON.stringify({ detail: "Service unavailable" }),
    { status: 503 },
  );
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
  dispatch("download_completed");
  await vi.waitFor(() => expect(log).toHaveBeenCalled());
  expect(get(trackStore).tracks).toEqual([track]);
  expect(get(trackStore).currentTrack).toEqual(track);
});
