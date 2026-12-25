import { toast } from "svelte-sonner";
import { get } from "svelte/store";
import { createTrackWithUrls, fetchTracks } from "./trackClient";
import {
  closeTrackUpdateEvents,
  connectTrackUpdateEvents,
} from "./trackEventsClient";
import { trackStore } from "$lib/stores/trackStore";
import { downloadStore } from "$lib/stores/downloadStore";
import { ytDlpVersionStore } from "$lib/stores/systemStore";
import type { MusEvent, Track } from "$lib/types";

let refresh: { stale: boolean } | null = null;
const batchWindowMs = 16;
const maxBatchSize = 100;
const additions: Track[] = [];
let batchTimer: ReturnType<typeof setTimeout>;

function flushAdditions() {
  if (!additions.length) return;
  clearTimeout(batchTimer);
  trackStore.addTracks(additions.splice(0));
}

export function handleMusEvent(payload: MusEvent): void {
  if (payload.action_key !== "track_added") flushAdditions();
  if (payload.message_to_show) {
    const toastType = payload.message_level || "info";
    toast[toastType](payload.message_to_show);
  }

  switch (payload.action_key) {
    case "track_added":
      if (payload.action_payload) {
        if (refresh) refresh.stale = true;
        additions.push(createTrackWithUrls(payload.action_payload));
        if (additions.length === 1)
          batchTimer = setTimeout(flushAdditions, batchWindowMs);
        if (additions.length >= maxBatchSize) flushAdditions();
      }
      break;
    case "track_updated":
      if (payload.action_payload) {
        if (refresh) refresh.stale = true;
        const track = createTrackWithUrls(payload.action_payload);
        const previousId = payload.action_payload.previous_id;
        if (typeof previousId === "string") {
          trackStore.updateTrack(track, previousId);
        } else {
          trackStore.updateTrack(track);
        }
      }
      break;
    case "track_deleted":
      if (
        payload.action_payload &&
        typeof payload.action_payload.id === "string"
      ) {
        if (refresh) refresh.stale = true;
        trackStore.deleteTrack(payload.action_payload.id);
      }
      break;
    case "download_started":
      downloadStore.startDownload();
      break;
    case "download_completed":
      downloadStore.setCompleted();
      void syncTracks();
      break;
    case "download_failed":
      if (typeof payload.action_payload?.error === "string") {
        downloadStore.downloadFailed(payload.action_payload.error);
      }
      break;
    case "yt_dlp_updated":
      if (
        payload.action_payload &&
        (typeof payload.action_payload.yt_dlp_version === "string" ||
          payload.action_payload.yt_dlp_version === null)
      ) {
        ytDlpVersionStore.set(payload.action_payload.yt_dlp_version);
      }
      break;
  }
}

async function syncTracks(): Promise<void> {
  if (refresh) {
    refresh.stale = true;
    return;
  }
  const request = { stale: false };
  refresh = request;
  do {
    flushAdditions();
    request.stale = false;
    try {
      const snapshot = await fetchTracks({ etag: get(trackStore).tracksEtag });
      if (refresh !== request || request.stale) continue;
      if (snapshot) trackStore.setTracks(snapshot.tracks, snapshot.etag);
      else {
        const { currentTrackId, tracks } = get(trackStore);
        if (!currentTrackId && tracks.length)
          trackStore.setCurrentTrackIndex(0);
      }
    } catch (error) {
      console.error("Failed to sync tracks", error);
    }
  } while (refresh === request && request.stale);
  if (refresh === request) refresh = null;
}

export function initEventHandlerService() {
  connectTrackUpdateEvents(handleMusEvent, () => {
    flushAdditions();
    downloadStore.onConnect();
    void syncTracks();
  });
  return () => {
    refresh = null;
    closeTrackUpdateEvents();
    flushAdditions();
  };
}
