<script lang="ts">
  import { tick } from "svelte";
  import { derived, fromStore } from "svelte/store";
  import type { AudioService } from "$lib/services/AudioService";
  import type { TimeRange, Track } from "$lib/types";
  import TrackItem from "./TrackItem.svelte";
  import LazyTrackMetadataModal from "./LazyTrackMetadataModal.svelte";
  import {
    selectedArtistStore,
    tracksStore,
    trackStore,
  } from "$lib/stores/trackStore";
  import { permissionsStore } from "$lib/stores/permissionsStore";
  import { browser } from "$app/env";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import X from "@lucide/svelte/icons/x";
  import { clearArtistFilter } from "$lib/utils/artistFilterNavigation";
  import { categoryLabels } from "$lib/utils/categoryMarkers";
  import {
    category,
    focusResult,
    libraryIndexes,
    matches,
    searchQuery,
    searchText,
  } from "$lib/trackSearch";

  let { audioService }: { audioService?: AudioService } = $props();

  const loading = derived(trackStore, (state) => state.tracksLoading);
  const currentTrackId = derived(trackStore, (state) => state.currentTrack?.id);
  const selectedCategoryLabel = $derived(
    $category ? (categoryLabels[$category] ?? $category) : "",
  );
  const visibleTrackCount = $derived($matches?.size ?? $libraryIndexes.length);
  let previousQuery = "";
  let returnScrollY = 0;

  $effect.pre(() => {
    if ($searchQuery === previousQuery) return;
    if (!previousQuery) returnScrollY = window.scrollY;
    previousQuery = $searchQuery;
    const top = $searchQuery ? 0 : returnScrollY;
    void tick().then(() => window.scrollTo({ top }));
  });

  function focusSearch() {
    const input = document.querySelector<HTMLInputElement>(
      "[data-library-search]",
    );
    if (!input || input.disabled) return;
    input.focus();
    if (document.activeElement === input) input.select();
    else
      document.querySelector<HTMLButtonElement>("[data-library-menu]")?.click();
  }

  function handleShortcut(event: KeyboardEvent) {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    const target = event.target;
    const key = event.code || event.key;
    if (target instanceof HTMLElement) {
      if (
        target.isContentEditable ||
        target.closest('input,textarea,select,[role="textbox"],[role="slider"]')
      )
        return;
      if (
        event.key === " " &&
        target.closest('button,a,summary,[role="button"]')
      )
        return;
    }
    if (
      document.querySelector(
        '[role="dialog"], [role="alertdialog"], dialog[open]',
      )
    )
      return;
    if (key === "Slash" || key === "/") {
      event.preventDefault();
      focusSearch();
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();
      if (!focusResult(key === "ArrowDown" ? 1 : -1, target)) focusSearch();
      return;
    }
    if (key === "Escape") {
      if ($searchText) $searchText = "";
      else if ($selectedArtistStore || $category) clearActiveFilter();
      return;
    }
    if (!audioService) return;
    if (event.repeat) {
      if (key === "Space" || key === " ") event.preventDefault();
      return;
    }
    switch (key) {
      case " ":
      case "Space":
      case "KeyK":
        if (isPlaying) audioService.pause();
        else audioService.play();
        break;
      case "ArrowLeft":
        trackStore.previousTrack(isPlaying);
        break;
      case "ArrowRight":
        trackStore.nextTrack(isPlaying);
        break;
      case "KeyM":
        audioService.toggleMute();
        break;
      case "KeyR":
        audioService.toggleRepeat();
        break;
      case "KeyS":
        trackStore.toggleShuffle();
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  const titleWidths = [7, 5, 9, 6, 8, 4, 10, 7.5];
  let placeholderCount = $state(1);

  function fitPlaceholders(list: HTMLElement) {
    const row = list.firstElementChild;
    if (!row) return;

    const observer = new ResizeObserver(() => {
      const height = row.getBoundingClientRect().height;
      if (height)
        placeholderCount = Math.max(1, Math.ceil(list.clientHeight / height));
    });
    observer.observe(list);
    observer.observe(row);
    return () => observer.disconnect();
  }

  function rowSelection(id: string) {
    return fromStore(derived(currentTrackId, (selected) => selected === id));
  }

  let isPlaying = $state(false);
  let currentTime = $state(0);
  let duration = $state(0);
  let bufferedRanges = $state<TimeRange[]>([]);

  let editingTrack = $state<Track | null>(null);
  let initialScrollDone = false;

  $effect(() => {
    if (!audioService) return;

    const unsubscribers = [
      audioService.isPlayingStore.subscribe((playing) => {
        isPlaying = playing;
      }),
      audioService.currentTimeStore.subscribe((time) => {
        currentTime = time;
      }),
      audioService.durationStore.subscribe((value) => {
        duration = value;
      }),
      audioService.currentBufferedRangesStore.subscribe((ranges) => {
        bufferedRanges = ranges;
      }),
    ];
    return () => unsubscribers.forEach((unsub) => unsub());
  });

  $effect(() => {
    if (!browser || initialScrollDone || $loading) return;

    initialScrollDone = true;
    const trackId = $currentTrackId;
    if (trackId) {
      void tick().then(() => {
        document.getElementById(`track-item-${trackId}`)?.scrollIntoView({
          block: "center",
        });
      });
    }
  });

  function clearActiveFilter() {
    if ($selectedArtistStore) {
      clearArtistFilter();
    } else {
      trackStore.clearCategoryFilter();
    }
  }
</script>

<svelte:window onkeydown={handleShortcut} />

<div data-testid="track-list" aria-busy={$loading}>
  {#if $searchQuery}
    <button
      type="button"
      class="desktop:hidden bg-muted/30 text-foreground mx-2 mb-2 flex min-h-10 max-w-[calc(100%-1rem)] cursor-pointer items-center gap-2 rounded-md px-3 text-sm"
      aria-label="Clear search for {$searchText.trim()}"
      onclick={() => ($searchText = "")}
    >
      <span class="truncate">Results for “{$searchText.trim()}”</span>
      <X class="text-muted-foreground size-4 shrink-0" />
    </button>
  {/if}
  {#if $selectedArtistStore || $category}
    <button
      type="button"
      class="border-border/40 bg-card/60 hover:bg-muted/30 mx-3 mb-3 flex w-[calc(100%-1.5rem)] cursor-pointer items-center gap-3 rounded-xl border px-3 py-3 text-left shadow-sm transition-colors"
      onclick={clearActiveFilter}
      aria-label="Back to all songs"
    >
      <span
        class="bg-muted/50 text-muted-foreground flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
      >
        <ArrowLeft class="h-5 w-5" />
      </span>
      <span class="min-w-0 flex-1">
        <span class="text-muted-foreground block text-xs font-medium">
          Back to all songs
        </span>
        <span class="block truncate text-base font-semibold">
          {$selectedArtistStore ?? selectedCategoryLabel}
        </span>
      </span>
      <span
        class="border-border/50 text-muted-foreground shrink-0 rounded-full border px-2.5 py-1 text-xs"
      >
        {visibleTrackCount}
        {visibleTrackCount === 1 ? "song" : "songs"}
      </span>
    </button>
  {/if}

  {#if $loading}
    <div class="@container">
      <div
        class="fixed h-dvh w-[100cqw]"
        role="status"
        aria-label="Loading tracks"
      >
        <span class="sr-only">Loading tracks...</span>
        <div
          {@attach fitPlaceholders}
          class="h-full motion-safe:animate-pulse"
          aria-hidden="true"
        >
          {#each Array(placeholderCount).keys() as i (i)}
            <div class="flex items-center gap-4 p-2">
              <div class="bg-muted/30 h-14 w-14 shrink-0 rounded-md"></div>
              <div class="flex min-w-0 flex-1 flex-col gap-2">
                <div
                  class="bg-muted/30 h-4 max-w-full rounded"
                  style:width="{titleWidths[i % titleWidths.length]}rem"
                ></div>
                <div class="bg-muted/20 h-3 w-16 max-w-full rounded"></div>
              </div>
              <div class="bg-muted/20 h-3 w-8 shrink-0 rounded"></div>
              {#if $permissionsStore.can_write_music_files}
                <div class="hidden p-1 md:block">
                  <div class="bg-muted/20 size-5 rounded"></div>
                </div>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    </div>
  {:else if $tracksStore.length === 0}
    <div class="flex h-32 w-full flex-col items-center justify-center">
      <p class="text-muted-foreground mb-2 text-center">
        No tracks available. Wait a second, we are scanning your music library.
      </p>
    </div>
  {:else}
    {#if visibleTrackCount === 0}
      <div class="flex h-32 w-full flex-col items-center justify-center">
        <p role="status" class="text-muted-foreground mb-2 text-center">
          {$searchQuery
            ? "No matching songs."
            : "No songs found for this filter."}
        </p>
      </div>
    {/if}
    {#each $libraryIndexes as index ($tracksStore[index].id)}
      {@const track = $tracksStore[index]}
      {@const selection = rowSelection(track.id)}
      <TrackItem
        {track}
        {index}
        hidden={$matches !== null && !$matches.has(index)}
        isSelected={selection.current}
        {audioService}
        {currentTime}
        {duration}
        {isPlaying}
        {bufferedRanges}
        onEdit={(track) => (editingTrack = track)}
      />
    {/each}
  {/if}
</div>

{#if editingTrack}
  <LazyTrackMetadataModal
    open={true}
    track={editingTrack}
    onClose={() => (editingTrack = null)}
  />
{/if}
