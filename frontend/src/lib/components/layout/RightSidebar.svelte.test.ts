import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/svelte";
import { get } from "svelte/store";
import { tick } from "svelte";
import RightSidebar from "./RightSidebar.svelte";
import { handleMusEvent } from "$lib/services/eventHandlerService";
import { trackStore } from "$lib/stores/trackStore";
import { fetchSystemInfo, updateYtDlp } from "$lib/services/systemClient";
import { trackUpdatesConnectionStatus } from "$lib/services/trackEventsClient";
import type { Track } from "$lib/types";

const { defaultSystemInfo } = vi.hoisted(() => ({
  defaultSystemInfo: {
    app_date: "2026-05-11",
    commit_sha: null,
    music_dir: {
      path: "/app_data/music",
      exists: true,
      is_directory: true,
      is_empty: false,
      can_write: true,
      warning: null,
    },
    yt_dlp_version: null,
  },
}));

// Mock the API client
vi.mock("$lib/services/systemClient", () => ({
  fetchSystemInfo: vi.fn().mockResolvedValue(defaultSystemInfo),
  updateYtDlp: vi.fn().mockResolvedValue({ yt_dlp_version: null, output: "" }),
}));

vi.mock("$lib/services/trackClient", () => ({
  fetchErroredTracks: vi.fn().mockResolvedValue([]),
}));

describe("RightSidebar", () => {
  beforeEach(() => {
    vi.mocked(fetchSystemInfo).mockResolvedValue(defaultSystemInfo);
    vi.mocked(updateYtDlp).mockResolvedValue({
      yt_dlp_version: null,
      output: "",
    });
    trackStore.reset();
    trackUpdatesConnectionStatus.set("disconnected");
  });

  it("plays the selected occurrence in the shuffle timeline without discarding history", async () => {
    const mockTrack1: Track = {
      id: "1",
      title: "Test Track 1",
      artist: "Test Artist",
      duration: 180,
      filename: "path1.mp3",
      updated_at: Date.now(),
      has_cover: false,
      cover_small_url: null,
      cover_original_url: null,
      opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
      tags: [],
    };

    const mockTrack2: Track = {
      id: "2",
      title: "Test Track 2",
      artist: "Test Artist",
      duration: 200,
      filename: "path2.mp3",
      updated_at: Date.now(),
      has_cover: false,
      cover_small_url: null,
      cover_original_url: null,
      opus_url: "/api/v1/tracks/2/opus-96k-v1.opus",
      tags: [],
    };

    trackStore.setTracks([mockTrack1, mockTrack2]);
    trackStore.toggleShuffle();
    trackStore.nextTrack();
    trackStore.nextTrack();
    trackStore.nextTrack();
    render(RightSidebar);

    const track1Entries = screen.getAllByRole("button", {
      name: "Play Test Track 1",
    });
    const track2Entries = screen.getAllByRole("button", {
      name: "Play Test Track 2",
    });
    expect(track2Entries[1]).toHaveAttribute("aria-current", "true");
    const previousRequest = get(trackStore).playRequestId;
    await fireEvent.click(track1Entries[1]);
    expect(get(trackStore).currentTrack).toBe(mockTrack1);
    expect(get(trackStore).playRequestId).toBe(previousRequest + 1);
    expect(track1Entries[1]).toHaveAttribute("aria-current", "true");

    trackStore.previousTrack();
    expect(get(trackStore).currentTrack).toBe(mockTrack2);
    trackStore.nextTrack();
    trackStore.nextTrack();
    await tick();
    expect(get(trackStore).currentTrack).toBe(mockTrack2);
    expect(track2Entries[1]).toHaveAttribute("aria-current", "true");

    await fireEvent.click(track2Entries[0]);
    expect(track2Entries[0]).toHaveAttribute("aria-current", "true");
    expect(track2Entries[1]).not.toHaveAttribute("aria-current");
  });

  it("should render top artists and filter by artist", async () => {
    const tracks: Track[] = [
      {
        id: "1",
        title: "Song 1 (Right version)",
        artist: "Artist A; Artist B",
        duration: 180,
        filename: "path1.mp3",
        updated_at: Date.now(),
        has_cover: false,
        cover_small_url: null,
        cover_original_url: null,
        opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
        tags: [],
      },
      {
        id: "2",
        title: "Song 2",
        artist: "Artist A",
        duration: 200,
        filename: "path2.mp3",
        updated_at: Date.now(),
        has_cover: false,
        cover_small_url: null,
        cover_original_url: null,
        opus_url: "/api/v1/tracks/2/opus-96k-v1.opus",
        tags: [],
      },
    ];

    trackStore.setTracks(tracks);
    render(RightSidebar);

    expect(screen.getByText("Artists")).toBeInTheDocument();
    expect(screen.getByText("Artist A")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();

    await fireEvent.click(screen.getByText("Artist A"));

    expect(get(trackStore).selectedArtist).toBe("Artist A");
  });

  it("renders non-empty categories and filters by category", async () => {
    const tracks: Track[] = [
      {
        id: "1",
        title: "Song 1 (Right version)",
        artist: "Artist A",
        duration: 180,
        filename: "path1.mp3",
        updated_at: Date.now(),
        has_cover: false,
        cover_small_url: null,
        cover_original_url: null,
        opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
        tags: [{ name: "right-version", display_name: "Right version" }],
      },
    ];

    trackStore.setTracks(tracks);
    render(RightSidebar);

    expect(await screen.findByText("Category")).toBeInTheDocument();
    expect(await screen.findByText("Right version")).toBeInTheDocument();
    expect(screen.queryByText("AI cover")).not.toBeInTheDocument();

    await fireEvent.click(
      screen.getByRole("button", { name: "Show Right version songs" }),
    );

    expect(get(trackStore).selectedCategory).toBe("right-version");
  });

  it("hides category section when no category tracks exist", () => {
    trackStore.setTracks([
      {
        id: "1",
        title: "Song 1",
        artist: "Artist A",
        duration: 180,
        filename: "path1.mp3",
        updated_at: Date.now(),
        has_cover: false,
        cover_small_url: null,
        cover_original_url: null,
        opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
        tags: [],
      },
    ]);

    render(RightSidebar);

    expect(screen.queryByText("Category")).not.toBeInTheDocument();
  });

  it("should not show selected artist summary in the sidebar", () => {
    const tracks: Track[] = [
      {
        id: "1",
        title: "Song 1",
        artist: "Artist A",
        duration: 180,
        filename: "path1.mp3",
        updated_at: Date.now(),
        has_cover: false,
        cover_small_url: null,
        cover_original_url: null,
        opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
        tags: [],
      },
    ];

    trackStore.setTracks(tracks);
    trackStore.setArtistFilter("Artist A");
    render(RightSidebar);

    expect(screen.queryByText("Showing Artist A")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Show Artist A songs" }),
    ).not.toBeInTheDocument();
  });

  it("should not filter artists with one song", async () => {
    const tracks: Track[] = [
      {
        id: "1",
        title: "Song 1",
        artist: "Artist A",
        duration: 180,
        filename: "path1.mp3",
        updated_at: Date.now(),
        has_cover: false,
        cover_small_url: null,
        cover_original_url: null,
        opus_url: "/api/v1/tracks/1/opus-96k-v1.opus",
        tags: [],
      },
    ];

    trackStore.setTracks(tracks);
    render(RightSidebar);

    expect(
      screen.queryByRole("button", { name: "Show Artist A songs" }),
    ).not.toBeInTheDocument();

    await fireEvent.click(screen.getByText("Artist A"));

    expect(get(trackStore).selectedArtist).toBeNull();
  });

  it("should show SSE status when disconnected", () => {
    render(RightSidebar);

    expect(screen.getByText("SSE disconnected")).toBeInTheDocument();
  });

  it("should hide SSE status when connected", () => {
    trackUpdatesConnectionStatus.set("connected");

    render(RightSidebar);

    expect(screen.queryByText(/^SSE /)).not.toBeInTheDocument();
  });

  it("shows a readable development build label", async () => {
    vi.mocked(fetchSystemInfo).mockResolvedValue({
      ...defaultSystemInfo,
      app_date: "unknown",
    });

    render(RightSidebar);

    expect(await screen.findByText("Development build")).toBeInTheDocument();
    expect(screen.queryByText("mus unknown")).not.toBeInTheDocument();
  });

  it("updates all mounted sidebars from yt-dlp SSE event", async () => {
    vi.mocked(fetchSystemInfo).mockResolvedValue({
      ...defaultSystemInfo,
      yt_dlp_version: "old-version",
    });

    render(RightSidebar);
    render(RightSidebar);

    expect(await screen.findAllByText("yt-dlp old-version")).toHaveLength(2);

    handleMusEvent({
      message_to_show: null,
      message_level: null,
      action_key: "yt_dlp_updated",
      action_payload: { yt_dlp_version: "new-version" },
    });

    expect(await screen.findAllByText("yt-dlp new-version")).toHaveLength(2);
  });
});
