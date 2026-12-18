import { toast } from "svelte-sonner";
import { createTrackWithUrls, fetchTracks } from "./trackClient";
import {
  closeTrackUpdateEvents,
  connectTrackUpdateEvents,
} from "./trackEventsClient";
import { trackStore } from "$lib/stores/trackStore";
import { downloadStore } from "$lib/stores/downloadStore";
import { ytDlpVersionStore } from "$lib/stores/systemStore";
import type { MusEvent } from "$lib/types";

let refresh: { stale: boolean } | null = null;

export function handleMusEvent(payload: MusEvent): void {
  if (payload.message_to_show) {
    const toastType = payload.message_level || "info";
    toast[toastType](payload.message_to_show);
  }

  switch (payload.action_key) {
    case "track_added":
      if (payload.action_payload) {
        if (refresh) refresh.stale = true;
        const track = createTrackWithUrls(payload.action_payload);
        trackStore.addTrack(track);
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
    request.stale = false;
    try {
      const tracks = await fetchTracks();
      if (refresh === request && !request.stale) trackStore.setTracks(tracks);
    } catch (error) {
      console.error("Failed to sync tracks", error);
    }
  } while (refresh === request && request.stale);
  if (refresh === request) refresh = null;
}

export function initEventHandlerService() {
  connectTrackUpdateEvents(handleMusEvent, () => {
    downloadStore.onConnect();
    void syncTracks();
  });
  return () => {
    refresh = null;
    closeTrackUpdateEvents();
  };
}
