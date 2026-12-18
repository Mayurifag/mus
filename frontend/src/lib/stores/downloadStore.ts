import { writable } from "svelte/store";

type DownloadState =
  | "idle"
  | "fetching_metadata"
  | "awaiting_review"
  | "downloading"
  | "completed"
  | "failed";

interface DownloadStoreState {
  state: DownloadState;
  error: string | null;
  url: string | null;
  title: string | null;
  artist: string | null;
  thumbnailUrl: string | null;
  duration: number | null;
  tags: string[];
  confirmation: { url: string } | null;
}

const initialState: DownloadStoreState = {
  state: "idle",
  error: null,
  url: null,
  title: null,
  artist: null,
  thumbnailUrl: null,
  duration: null,
  tags: [],
  confirmation: null,
};

function createDownloadStore() {
  const { subscribe, set, update } = writable<DownloadStoreState>(initialState);
  let pending: { draft: DownloadStoreState; reconnected: boolean } | null =
    null;

  function jobEvent(
    state: "downloading" | "completed" | "failed",
    error: string | null = null,
  ) {
    update((current) => {
      if (
        current.state === "fetching_metadata" ||
        (current.state === "awaiting_review" && !pending)
      )
        return current;
      return { ...current, state, error };
    });
  }

  return {
    subscribe,
    setFetchingMetadata: (url: string) =>
      update((state) => ({
        ...state,
        state: "fetching_metadata",
        error: null,
        url,
      })),
    setAwaitingReview: ({
      title,
      artist,
      thumbnailUrl,
      duration,
      tags,
    }: {
      title: string;
      artist: string;
      thumbnailUrl: string | null;
      duration: number | null;
      tags?: string[];
    }) =>
      update((state) => ({
        ...state,
        state: "awaiting_review",
        error: null,
        title,
        artist,
        thumbnailUrl,
        duration,
        tags: tags ?? [],
      })),
    beginConfirmation: (draft: DownloadStoreState) => {
      pending = { draft, reconnected: false };
    },
    cancelConfirmation: (open: boolean) => {
      if (pending) set(open ? pending.draft : initialState);
      pending = null;
    },
    confirm: (url: string) => {
      const reconnected = pending?.reconnected;
      pending = null;
      update((current) => ({
        ...current,
        state:
          current.state === "awaiting_review"
            ? reconnected
              ? "idle"
              : "downloading"
            : current.state,
        confirmation: { url },
      }));
    },
    onConnect: () => {
      if (pending) pending.reconnected = true;
      update((current) =>
        current.state === "downloading" ? initialState : current,
      );
    },
    startDownload: () => jobEvent("downloading"),
    setCompleted: () => jobEvent("completed"),
    downloadFailed: (error: string) => jobEvent("failed", error),
    setFailed: (error: string) =>
      update((state) => ({
        ...state,
        state: "failed",
        error,
      })),
    reset: () => set(initialState),
  };
}

export const downloadStore = createDownloadStore();
