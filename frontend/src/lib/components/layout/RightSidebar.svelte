<script lang="ts">
  import {
    artistCountsStore,
    categoryCountsStore,
    trackStore,
  } from "$lib/stores/trackStore";
  import { audioServiceStore } from "$lib/stores/audioServiceStore";

  import AlertTriangle from "@lucide/svelte/icons/triangle-alert";
  import Play from "@lucide/svelte/icons/play";
  import X from "@lucide/svelte/icons/x";
  import { formatArtistsForDisplay } from "$lib/utils/formatters";
  import ErrorItem from "$lib/components/domain/ErrorItem.svelte";
  import DownloadManager from "$lib/components/domain/DownloadManager.svelte";
  import LibrarySearch from "$lib/components/domain/LibrarySearch.svelte";
  import ArtistLinks from "$lib/components/domain/ArtistLinks.svelte";
  import type { Track } from "$lib/types";
  import {
    clearArtistFilter,
    selectArtistFilter,
  } from "$lib/utils/artistFilterNavigation";
  import {
    fetchSystemInfo,
    updateYtDlp,
    type SystemInfo,
  } from "$lib/services/systemClient";
  import { fetchErroredTracks } from "$lib/services/trackClient";
  import { trackUpdatesConnectionStatus } from "$lib/services/trackEventsClient";
  import {
    categoryLabels,
    categoryNames,
    displayTrackTitle,
  } from "$lib/utils/categoryMarkers";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import { ytDlpVersionStore } from "$lib/stores/systemStore";

  const HISTORY_RADIUS = 5;
  let { onShowResults }: { onShowResults?: () => void } = $props();

  let erroredTracks = $state<Track[]>([]);
  let systemInfo = $state<SystemInfo>({
    app_date: "unknown",
    commit_sha: null,
    music_dir: {
      path: "",
      exists: false,
      is_directory: false,
      is_empty: null,
      can_write: false,
      warning: null,
    },
    yt_dlp_version: null,
  });
  let isUpdatingYtDlp = $state(false);

  onMount(async () => {
    erroredTracks = await fetchErroredTracks();
  });

  onMount(async () => {
    systemInfo = await fetchSystemInfo();
    ytDlpVersionStore.set(systemInfo.yt_dlp_version);
  });

  async function handleYtDlpUpdate() {
    if (isUpdatingYtDlp) return;
    isUpdatingYtDlp = true;
    toast.info("Updating yt-dlp...");
    try {
      const result = await updateYtDlp();
      ytDlpVersionStore.set(result.yt_dlp_version);
      toast.success(`yt-dlp updated to ${result.yt_dlp_version ?? "unknown"}`);
    } catch (error) {
      console.error("yt-dlp update failed", error);
      toast.error("Failed to update yt-dlp");
    } finally {
      isUpdatingYtDlp = false;
    }
  }

  function removeErroredTrack(trackId: string) {
    erroredTracks = erroredTracks.filter((track) => track.id !== trackId);
  }

  const showTimeline = $derived(
    $trackStore.is_shuffle &&
      !$trackStore.searchShuffle &&
      $trackStore.playHistory.length > 1,
  );

  const buildLabel = $derived.by(() => {
    const commit = systemInfo.commit_sha?.slice(0, 7);
    if (systemInfo.app_date !== "unknown") {
      return `Build ${systemInfo.app_date}${commit ? ` (${commit})` : ""}`;
    }
    return commit ? `Development build (${commit})` : "Development build";
  });

  const selectedArtist = $derived($trackStore.selectedArtist);
  const selectedCategory = $derived($trackStore.selectedCategory);

  const topArtists = $derived.by(() => {
    return Object.entries($artistCountsStore)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 12);
  });

  function canSelectArtist(name: string, count: number): boolean {
    return selectedArtist !== name && count > 1;
  }

  const categories = $derived.by(() =>
    categoryNames
      .map((name) => ({ name, displayName: categoryLabels[name] }))
      .map((category) => ({
        ...category,
        count: $categoryCountsStore[category.name] ?? 0,
      }))
      .filter((category) => category.count > 0),
  );

  const timelineStart = $derived(
    Math.max(0, $trackStore.historyPosition - HISTORY_RADIUS),
  );
  const timelineTracks = $derived(
    $trackStore.playHistory.slice(
      timelineStart,
      $trackStore.historyPosition + HISTORY_RADIUS + 1,
    ),
  );

  function playTimelineTrack(track: Track, position: number) {
    const alreadySelected = track.id === $trackStore.currentTrackId;
    trackStore.playHistoryTrack(position);
    if (alreadySelected) $audioServiceStore?.play();
  }
</script>

<div class="bg-card/50 flex h-full w-full flex-col backdrop-blur-sm">
  <div class="scrollbar-hidden flex-1 overflow-y-auto">
    <LibrarySearch {onShowResults} />
    <div class="border-border/30 border-b p-4">
      <DownloadManager />
    </div>

    {#if $trackStore.queue.length}
      <section class="border-border/30 border-b p-4" aria-label="Queue">
        <div class="mb-2 flex items-center justify-between">
          <h4 class="text-sm font-semibold">
            Up next ({$trackStore.queue.length})
          </h4>
          <button
            type="button"
            class="text-muted-foreground hover:text-foreground cursor-pointer text-xs"
            onclick={trackStore.clearQueue}
          >
            Clear queue
          </button>
        </div>
        <ol class="max-h-60 overflow-y-auto">
          {#each $trackStore.queue as track, index (index)}
            {@const title = displayTrackTitle(track)}
            <li class="flex items-center gap-2 py-1 text-xs">
              <span class="text-muted-foreground">{index + 1}</span>
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm" {title}>{title}</div>
                <div class="text-muted-foreground truncate">
                  {formatArtistsForDisplay(track.artist)}
                </div>
              </div>
              <button
                type="button"
                title="Remove from queue"
                aria-label="Remove {title} from queue"
                class="text-muted-foreground hover:text-foreground hover:bg-muted grid size-9 shrink-0 cursor-pointer place-items-center rounded-md"
                onclick={() => trackStore.removeQueuedTrack(index)}
              >
                <X class="size-4" />
              </button>
            </li>
          {/each}
        </ol>
      </section>
    {/if}

    {#if systemInfo.music_dir.warning}
      <div class="border-border/30 border-b p-4">
        <div class="text-destructive flex gap-2 text-sm">
          <AlertTriangle size={16} class="mt-0.5 shrink-0" />
          <div>
            <div class="font-medium">Music folder unavailable</div>
            <div class="text-muted-foreground mt-1 text-xs">
              {systemInfo.music_dir.warning}
            </div>
          </div>
        </div>
      </div>
    {/if}

    {#if topArtists.length > 0 || selectedArtist}
      <div class="border-border/30 border-b p-4">
        <div class="mb-3 flex items-center justify-between gap-3">
          <h4 class="text-foreground text-sm font-semibold">Artists</h4>
          {#if selectedArtist}
            <button
              type="button"
              class="text-muted-foreground hover:text-foreground text-xs transition-colors"
              onclick={clearArtistFilter}
            >
              Clear
            </button>
          {/if}
        </div>

        <div class="space-y-1">
          {#each topArtists as artist (artist.name)}
            {#if canSelectArtist(artist.name, artist.count)}
              <button
                type="button"
                class="text-muted-foreground hover:bg-muted/30 hover:text-foreground flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors"
                title="Show {artist.name} songs"
                aria-label="Show {artist.name} songs"
                onclick={() => selectArtistFilter(artist.name)}
              >
                <span class="truncate">{artist.name}</span>
                <span class="text-xs opacity-70">{artist.count}</span>
              </button>
            {:else}
              <div
                class="text-muted-foreground flex w-full cursor-default items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm {selectedArtist ===
                artist.name
                  ? 'bg-muted/20'
                  : ''}"
              >
                <span class="truncate">{artist.name}</span>
                <span class="text-xs opacity-70">{artist.count}</span>
              </div>
            {/if}
          {/each}
        </div>
      </div>
    {/if}

    {#if categories.length > 0}
      <div class="border-border/30 border-b p-4">
        <div class="mb-3 flex items-center justify-between gap-3">
          <h4 class="text-foreground text-sm font-semibold">Category</h4>
          {#if selectedCategory}
            <button
              type="button"
              class="text-muted-foreground hover:text-foreground text-xs transition-colors"
              onclick={trackStore.clearCategoryFilter}
            >
              Clear
            </button>
          {/if}
        </div>

        <div class="space-y-1">
          {#each categories as category (category.name)}
            <button
              type="button"
              class="text-muted-foreground hover:bg-muted/30 hover:text-foreground flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors {selectedCategory ===
              category.name
                ? 'bg-muted/20 text-foreground'
                : ''}"
              aria-label="Show {category.displayName} songs"
              onclick={() => trackStore.setCategoryFilter(category.name)}
            >
              <span class="truncate">{category.displayName}</span>
              <span class="text-xs opacity-70">{category.count}</span>
            </button>
          {/each}
        </div>
      </div>
    {/if}

    {#if erroredTracks.length > 0}
      <div class="border-border/30 border-b p-4">
        <h4
          class="text-foreground mb-3 flex items-center gap-2 text-sm font-semibold"
        >
          <AlertTriangle size={16} class="text-destructive" />
          Errors ({erroredTracks.length})
        </h4>

        <div class="space-y-2">
          {#each erroredTracks as track (track.id)}
            <ErrorItem
              {track}
              onRequeue={() => removeErroredTrack(track.id)}
              onDelete={() => removeErroredTrack(track.id)}
            />
          {/each}
        </div>
      </div>
    {/if}

    {#if showTimeline}
      <div class="border-border/30 border-b p-4">
        <h4 class="text-foreground mb-3 text-sm font-semibold">
          Playback Timeline
        </h4>

        <div class="space-y-1.5">
          {#each timelineTracks as track, index (timelineStart + index)}
            {@const position = timelineStart + index}
            {@const isCurrent = position === $trackStore.historyPosition}
            <div
              class="rounded-md px-2 py-1 text-xs {isCurrent
                ? 'bg-accent/10'
                : ''}"
            >
              <button
                type="button"
                aria-label="Play {track.title}"
                aria-current={isCurrent ? "true" : undefined}
                class="hover:text-accent focus-visible:ring-accent flex w-full cursor-pointer items-center gap-3 rounded-sm text-left transition-colors focus-visible:ring-1 focus-visible:outline-none {isCurrent
                  ? 'text-accent font-medium'
                  : 'text-muted-foreground'}"
                onclick={() => playTimelineTrack(track, position)}
              >
                <Play class="h-3 w-3 shrink-0" />
                <span class="truncate">{track.title}</span>
              </button>
              <div class="text-muted-foreground truncate pl-6">
                <ArtistLinks artist={track.artist} />
              </div>
            </div>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  <details
    class="border-border/50 text-muted-foreground max-h-1/2 overflow-y-auto border-t p-3 text-xs"
  >
    <summary class="hover:text-foreground cursor-pointer">
      Keyboard shortcuts
    </summary>
    <dl class="mt-2 grid grid-cols-[1fr_auto] gap-1">
      <dt>Play or pause</dt>
      <dd>Space / K</dd>
      <dt>Previous / next track</dt>
      <dd>← / →</dd>
      <dt>Mute</dt>
      <dd>M</dd>
      <dt>Shuffle</dt>
      <dd>S</dd>
      <dt>Repeat</dt>
      <dd>R</dd>
      <dt>Search</dt>
      <dd>/</dd>
      <dt>Browse songs</dt>
      <dd>↑ / ↓</dd>
      <dt>Play selected song</dt>
      <dd>Enter</dd>
      <dt>Clear search or filter</dt>
      <dd>Esc</dd>
    </dl>
  </details>
  <div class="border-border/50 border-t p-3 text-xs">
    <div class="text-muted-foreground flex items-center justify-between gap-3">
      <div class="min-w-0 space-y-1">
        <div class="truncate">{buildLabel}</div>
        <div class="truncate">yt-dlp {$ytDlpVersionStore ?? "unknown"}</div>
        {#if $trackUpdatesConnectionStatus !== "connected"}
          <div class="truncate">SSE {$trackUpdatesConnectionStatus}</div>
        {/if}
      </div>
      <button
        type="button"
        onclick={handleYtDlpUpdate}
        disabled={isUpdatingYtDlp}
        class="border-border/50 hover:text-foreground hover:border-accent/60 shrink-0 rounded-md border px-2 py-1 transition-colors disabled:opacity-50"
      >
        {isUpdatingYtDlp ? "Updating" : "Update"}
      </button>
    </div>
  </div>
</div>
