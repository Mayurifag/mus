import type { AudioCut, Track } from "$lib/types";
import { API_BASE_URL, PUBLIC_API_HOST } from "$lib/services/apiBase";
import { handleApiResponse, ensureApiResponse } from "$lib/utils/apiUtils";

function createCoverUrl(url: string | null): string | null {
  return url ? `${PUBLIC_API_HOST}${url}` : null;
}

export function createTrackWithUrls(
  trackData: Record<string, unknown> | Track,
): Track {
  const track = trackData as Track;
  return {
    ...track,
    cover_small_url: createCoverUrl(track.cover_small_url),
    cover_original_url: createCoverUrl(track.cover_original_url),
    opus_url: `${PUBLIC_API_HOST}${track.opus_url}`,
  };
}

interface TrackSnapshot {
  tracks: Track[];
  etag: string | null;
}

interface TrackRequest {
  category?: string | null;
  fetchFn?: typeof fetch;
  etag?: string | null;
}

export function fetchTracks(): Promise<TrackSnapshot>;
export function fetchTracks(
  request: TrackRequest,
): Promise<TrackSnapshot | null>;
export async function fetchTracks({
  category,
  fetchFn = fetch,
  etag,
}: TrackRequest = {}): Promise<TrackSnapshot | null> {
  const suffix = category ? `?category=${encodeURIComponent(category)}` : "";
  const url = `${API_BASE_URL}/tracks${suffix}`;
  const response = etag
    ? await fetchFn(url, {
        cache: "no-store",
        headers: { "If-None-Match": etag },
      })
    : await fetchFn(url);
  if (etag && response.status === 304) return null;
  const tracks = await handleApiResponse<Track[]>(response, "fetchTracks");
  return {
    tracks: tracks.map(createTrackWithUrls),
    etag: response.headers.get("ETag"),
  };
}

export async function updateTrack(
  trackId: string,
  updateData: {
    title?: string;
    artist?: string;
    rename_file?: boolean;
    artwork_url?: string;
    tags?: string[];
    remove_section?: AudioCut;
  },
): Promise<{ status: "queued" | "no_changes" }> {
  const response = await fetch(`${API_BASE_URL}/tracks/${trackId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updateData),
  });
  return handleApiResponse(response, "updateTrack");
}

export async function fetchTrackCutInfo(
  trackId: string,
  signal?: AbortSignal,
): Promise<{ duration_seconds: number }> {
  const response = await fetch(`${API_BASE_URL}/tracks/${trackId}/cut-info`, {
    signal,
  });
  return handleApiResponse(response);
}

export async function fetchTrackCutPreview(
  trackId: string,
  cut: AudioCut,
  selectionOnly: boolean,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await fetch(
    `${API_BASE_URL}/tracks/${trackId}/cut-preview`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        remove_section: cut,
        selection_only: selectionOnly,
      }),
      signal,
    },
  );
  await ensureApiResponse(response, "fetchTrackCutPreview");
  return response.blob();
}

export async function deleteTrack(trackId: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/tracks/${trackId}`, {
    method: "DELETE",
  });
  await ensureApiResponse(response, "deleteTrack");
}

export async function fetchErroredTracks(): Promise<Track[]> {
  try {
    const response = await fetch(`${API_BASE_URL}/errors/tracks`);
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    console.error("Error fetching errored tracks:", error);
    return [];
  }
}

export async function requeueTrack(trackId: string): Promise<void> {
  const response = await fetch(
    `${API_BASE_URL}/errors/tracks/${trackId}/requeue`,
    { method: "POST" },
  );
  await ensureApiResponse(response, "requeueTrack");
}
