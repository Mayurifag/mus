import { afterEach, expect, it, vi } from "vitest";
import { get } from "svelte/store";
import { toast } from "svelte-sonner";
import { handleMusEvent, initEventHandlerService } from "./eventHandlerService";
import { trackStore } from "$lib/stores/trackStore";
import { downloadStore } from "$lib/stores/downloadStore";
import { ytDlpVersionStore } from "$lib/stores/systemStore";
import type { Track } from "$lib/types";

vi.mock("svelte-sonner", () => ({
  toast: { success: vi.fn(), info: vi.fn() },
}));

afterEach(() => {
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

it("refreshes on connection and ignores responses after disconnect", async () => {
  const source = { onopen: () => {}, close: vi.fn() };
  vi.stubGlobal(
    "EventSource",
    vi.fn(function () {
      return source;
    }),
  );
  vi.spyOn(console, "info").mockImplementation(() => {});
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
  source.onopen();
  expect(get(downloadStore).state).toBe("idle");
  disconnect();
  late.resolve(Response.json([]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(source.close).toHaveBeenCalledOnce();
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
