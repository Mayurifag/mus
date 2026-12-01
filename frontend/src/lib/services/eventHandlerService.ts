import { toast } from "svelte-sonner";
import { createTrackWithUrls, fetchTracks } from "./trackClient";
import { connectTrackUpdateEvents } from "./trackEventsClient";
import { trackStore } from "$lib/stores/trackStore";
import { downloadStore } from "$lib/stores/downloadStore";
import { ytDlpVersionStore } from "$lib/stores/systemStore";
import type { MusEvent, DownloadFailedPayload } from "$lib/types";

export function handleMusEvent(payload: MusEvent): void {
  if (payload.message_to_show) {
    const toastType = payload.message_level || "info";
    toast[toastType](payload.message_to_show);
  }

  switch (payload.action_key) {
    case "track_added":
      if (payload.action_payload) {
        const track = createTrackWithUrls(payload.action_payload);
        trackStore.addTrack(track);
      }
      break;
    case "track_updated":
      if (payload.action_payload) {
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
      if (payload.action_payload) {
        const failedPayload =
          payload.action_payload as unknown as DownloadFailedPayload;
        downloadStore.setFailed(failedPayload.error);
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
  try {
    const tracks = await fetchTracks();
    trackStore.setTracks(tracks);
  } catch (error) {
    console.error("Failed to sync tracks", error);
  }
}

export function initEventHandlerService(): void {
  connectTrackUpdateEvents(handleMusEvent, () => {
    void syncTracks();
  });
}
