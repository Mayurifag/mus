import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/svelte";
import { createRawSnippet, tick } from "svelte";
import { get } from "svelte/store";
import Layout from "./+layout.svelte";
import { trackStore } from "$lib/stores/trackStore";
import { audioServiceStore } from "$lib/stores/audioServiceStore";
import { handleMusEvent } from "$lib/services/eventHandlerService";
import * as playerClient from "$lib/services/playerClient";
import type { Track } from "$lib/types";

const track: Track = {
  id: "last",
  title: "Last track",
  artist: "Artist",
  filename: "last.mp3",
  duration: 180,
  updated_at: 1,
  has_cover: false,
  cover_original_url: null,
  cover_small_url: null,
  opus_url: "/api/v1/tracks/last/opus-96k-v1.opus",
  tags: [],
};
const session = {
  metadata: null as MediaMetadata | null,
  playbackState: "none",
  setActionHandler: vi.fn(),
};
let originalSession: PropertyDescriptor | undefined;
let originalTitle: string;
let savedTrackId: string | null;
let playerStateStatus: number;

function currentAudioTime() {
  const service = get(audioServiceStore);
  return service && get(service.currentTimeStore);
}

beforeEach(() => {
  savedTrackId = track.id;
  playerStateStatus = 200;
  originalTitle = document.title;
  document.title = "mus";
  originalSession = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: session,
  });
  vi.stubGlobal(
    "MediaMetadata",
    class {
      constructor(data: MediaMetadataInit) {
        Object.assign(this, data);
      }
    },
  );
  session.metadata = null;
  session.playbackState = "none";
  session.setActionHandler.mockClear();
  trackStore.reset();
  const json = (data: unknown) => new Response(JSON.stringify(data));
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/tracks"))
        return Promise.resolve(
          json(url.endsWith("/errors/tracks") ? [] : [track]),
        );
      if (url.endsWith("/player/state")) {
        if (playerStateStatus !== 200)
          return Promise.resolve(
            new Response(null, { status: playerStateStatus }),
          );
        return Promise.resolve(
          json({
            current_track_id: savedTrackId,
            progress_seconds: 32,
            volume_level: 1,
            is_muted: false,
            is_playing: false,
            is_shuffle: false,
            is_repeat: false,
          }),
        );
      }
      if (url.endsWith("/system/permissions"))
        return Promise.resolve(json({ can_write_music_files: false }));
      return Promise.resolve(
        json({
          app_date: "unknown",
          commit_sha: null,
          music_dir: { warning: null },
          yt_dlp_version: null,
        }),
      );
    }),
  );
  vi.stubGlobal(
    "EventSource",
    class {
      close() {}
    },
  );
  const playing = new WeakSet<HTMLMediaElement>();
  vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(
    function (this: HTMLMediaElement) {
      return !playing.has(this);
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    playing.add(this);
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    playing.delete(this);
    this.dispatchEvent(new Event("pause"));
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  trackStore.reset();
  if (originalSession)
    Object.defineProperty(navigator, "mediaSession", originalSession);
  else Reflect.deleteProperty(navigator, "mediaSession");
  document.title = originalTitle;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("selection cleanup through the layout", () => {
  it("does not save fallback progress on hide after a failed restore until playback starts", async () => {
    playerStateStatus = 503;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const sendBeacon = vi
      .spyOn(playerClient, "sendPlayerStateBeacon")
      .mockImplementation(() => {});
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() => expect(document.title).toBe("Artist - Last track"));
      document.dispatchEvent(new Event("visibilitychange"));
      expect(sendBeacon).not.toHaveBeenCalled();

      const service = get(audioServiceStore)!;
      service.play();
      service.setTime(14);
      await tick();
      sendBeacon.mockClear();
      document.dispatchEvent(new Event("visibilitychange"));
      expect(sendBeacon).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          current_track_id: track.id,
          progress_seconds: 14,
        }),
      );
    } finally {
      unmount();
    }
  });

  it("keeps precise playback time when the slider rounds to whole seconds", async () => {
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() => expect(currentAudioTime()).toBe(32));
      const audio = document.querySelector("audio");
      if (!audio) throw new Error("Missing audio player");
      expect(audio.getAttribute("src")).toBeNull();
      expect(
        document.querySelector('[aria-label="Playback position"]'),
      ).toHaveAttribute("aria-valuemax", "180");
      get(audioServiceStore)?.play();
      audio.dispatchEvent(new Event("loadedmetadata"));
      audio.currentTime = 32.75;
      audio.dispatchEvent(new Event("timeupdate"));
      await tick();
      expect(currentAudioTime()).toBe(32.75);
    } finally {
      unmount();
    }
  });

  it("keeps playing through repeated songs when retracing shuffle history", async () => {
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() => expect(currentAudioTime()).toBe(32));
      const audio = document.querySelector("audio");
      if (!audio) throw new Error("Missing audio player");
      trackStore.toggleShuffle();
      trackStore.enqueue(track.id, "next");
      trackStore.nextTrack();
      await tick();
      expect(audio.paused).toBe(true);
      trackStore.previousTrack();
      await tick();
      get(audioServiceStore)?.play();
      audio.pause();
      audio.dispatchEvent(new Event("ended"));
      await tick();
      expect(audio.paused).toBe(false);
    } finally {
      unmount();
    }
  });

  it("restarts a queued repeat and advances through the queue when audio ends", async () => {
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() => expect(currentAudioTime()).toBe(32));
      const audio = document.querySelector("audio");
      if (!audio) throw new Error("Missing audio player");
      trackStore.addTrack({
        ...track,
        id: "another",
        opus_url: "/another.opus",
      });
      trackStore.enqueue("another", "last");
      trackStore.enqueue(track.id, "next");
      audio.dispatchEvent(new Event("ended"));
      await tick();
      expect(currentAudioTime()).toBe(0);
      expect(audio.paused).toBe(false);
      audio.dispatchEvent(new Event("ended"));
      await tick();
      expect(audio.src).toMatch(/\/another\.opus$/);
      expect(audio.paused).toBe(false);
      expect(get(trackStore).queue).toEqual([]);
    } finally {
      unmount();
    }
  });

  it("warms the next stream only after playback starts", async () => {
    const next = {
      ...track,
      id: "next",
      opus_url: "/api/v1/tracks/next/opus-96k-v1.opus",
    };
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() => expect(currentAudioTime()).toBe(32));
      const service = get(audioServiceStore)!;
      trackStore.addTrack(next);
      await tick();
      expect(fetch).not.toHaveBeenCalledWith(next.opus_url, expect.anything());

      service.play();
      await tick();
      expect(fetch).not.toHaveBeenCalledWith(next.opus_url, expect.anything());
      document.querySelector("audio")!.dispatchEvent(new Event("playing"));
      await waitFor(() =>
        expect(fetch).toHaveBeenCalledWith(next.opus_url, {
          headers: { Range: "bytes=0-98303" },
          signal: expect.any(AbortSignal),
        }),
      );
    } finally {
      unmount();
    }
  });

  it("initializes the fallback selection when the saved track no longer exists", async () => {
    savedTrackId = "missing";
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() => expect(document.title).toBe("Artist - Last track"));
      const service = get(audioServiceStore)!;
      expect(get(service.isPlayingStore)).toBe(false);
      expect(get(service.currentTimeStore)).toBe(0);
      service.play();
      expect(get(service.isPlayingStore)).toBe(true);
      expect(
        new URL(
          document.querySelector("audio")!.getAttribute("src")!,
          document.baseURI,
        ).pathname,
      ).toBe(track.opus_url);
    } finally {
      unmount();
    }
  });

  it("refreshes edited playback metadata without replacing the active stream", async () => {
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() => expect(currentAudioTime()).toBe(32));
      const service = get(audioServiceStore)!;
      const audio = document.querySelector("audio")!;
      service.play();
      const source = audio.getAttribute("src");
      trackStore.updateTrack({ ...track, title: "Updated title" });
      await tick();

      expect(document.title).toBe("Artist - Updated title");
      expect(session.metadata?.title).toBe("Updated title");
      expect(get(service.isPlayingStore)).toBe(true);
      expect(audio.getAttribute("src")).toBe(source);
    } finally {
      unmount();
    }
  });

  it("keeps playing when a scanner update replaces the track ID", async () => {
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() => expect(currentAudioTime()).toBe(32));
      const service = get(audioServiceStore)!;
      const audio = document.querySelector("audio")!;
      service.play();
      const updated = {
        ...track,
        id: "updated",
        opus_url: "/api/v1/tracks/updated/opus-96k-v1.opus",
      };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(JSON.stringify([updated]))),
      );

      handleMusEvent({
        action_key: "track_updated",
        action_payload: { ...updated, previous_id: track.id },
        message_to_show: null,
        message_level: "info",
      });

      await waitFor(() =>
        expect(get(trackStore).currentTrack?.id).toBe(updated.id),
      );
      await tick();
      expect(get(service.isPlayingStore)).toBe(true);
      expect(get(trackStore).playHistory[0].id).toBe(updated.id);
      expect(
        new URL(audio.getAttribute("src")!, document.baseURI).pathname,
      ).toBe(updated.opus_url);
    } finally {
      unmount();
    }
  });

  it("stops the last playing track and releases its media-session resources", async () => {
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() =>
        expect(get(trackStore).currentTrack?.id).toBe(track.id),
      );
      const service = get(audioServiceStore)!;
      const audio = document.querySelector("audio")!;
      service.play();
      expect(get(service.isPlayingStore)).toBe(true);
      expect(
        new URL(audio.getAttribute("src")!, document.baseURI).pathname,
      ).toBe(track.opus_url);
      expect(session.metadata).not.toBeNull();
      vi.stubGlobal("crypto", {});
      handleMusEvent({
        action_key: "track_deleted",
        action_payload: { id: track.id },
        message_to_show: "Deleted track",
        message_level: "info",
      });
      await tick();
      expect(get(trackStore).currentTrack).toBeNull();
      expect(get(service.isPlayingStore)).toBe(false);
      expect(audio.getAttribute("src")).toBeNull();
      expect(get(service.currentTimeStore)).toBe(0);
      expect(get(service.durationStore)).toBe(0);
      expect(get(service.currentBufferedRangesStore)).toEqual([]);
      expect(session.metadata).toBeNull();
      expect(session.playbackState).toBe("none");
      expect(session.setActionHandler).toHaveBeenCalledWith("play", null);
      expect(document.title).toBe("mus");

      trackStore.addTrack(track);
      trackStore.playTrack(0);
      await tick();
      expect(get(service.isPlayingStore)).toBe(true);
      expect(
        new URL(audio.getAttribute("src")!, document.baseURI).pathname,
      ).toBe(track.opus_url);
    } finally {
      unmount();
    }
  });

  it("clears a deleted paused selection before a late metadata event can load it", async () => {
    const children = createRawSnippet(() => ({ render: () => "<div></div>" }));
    const { unmount } = render(Layout, { props: { children } });
    try {
      await waitFor(() => expect(currentAudioTime()).toBe(32));
      const audio = document.querySelector("audio")!;
      expect(audio.getAttribute("src")).toBeNull();
      trackStore.deleteTrack(track.id);
      await tick();
      audio.dispatchEvent(new Event("loadedmetadata"));
      expect(audio.getAttribute("src")).toBeNull();
      expect(currentAudioTime()).toBe(0);
    } finally {
      unmount();
    }
  });
});
