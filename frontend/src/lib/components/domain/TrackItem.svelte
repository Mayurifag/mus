<script lang="ts">
  import type { Track, TimeRange } from "$lib/types";
  import type { AudioService } from "$lib/services/AudioService";
  import { trackStore } from "$lib/stores/trackStore";
  import { permissionsStore } from "$lib/stores/permissionsStore";
  import { Slider } from "$lib/components/ui/slider";
  import Pencil from "@lucide/svelte/icons/pencil";
  import ListStart from "@lucide/svelte/icons/list-start";
  import ListPlus from "@lucide/svelte/icons/list-plus";
  import { formatDuration } from "$lib/utils/formatters";
  import {
    categoryLabels,
    displayTrackTitle,
    trackCategoryNames,
  } from "$lib/utils/categoryMarkers";
  import ArtistLinks from "$lib/components/domain/ArtistLinks.svelte";
  import TrackCover from "./TrackCover.svelte";

  let {
    track,
    hidden = false,
    isSelected = false,
    index,
    audioService,
    currentTime,
    duration,
    isPlaying,
    bufferedRanges,
    onEdit,
  }: {
    track: Track;
    hidden?: boolean;
    isSelected?: boolean;
    index: number;
    audioService?: AudioService;
    currentTime?: number;
    duration?: number;
    isPlaying?: boolean;
    bufferedRanges?: TimeRange[];
    onEdit?: (track: Track) => void;
  } = $props();

  const trackTitle = $derived(displayTrackTitle(track));
  const coverUrl = $derived(track.has_cover ? track.cover_small_url : null);
  const trackCategories = $derived(trackCategoryNames(track));
  const actionClass =
    "hover:bg-muted hover:text-foreground focus-visible:ring-ring grid size-10 cursor-pointer place-items-center rounded-md focus-visible:ring-2 focus-visible:outline-none sm:size-9";

  function playTrack() {
    if (!isSelected || !audioService) {
      trackStore.playTrack(index);
    } else if (isPlaying) {
      audioService.pause();
    } else {
      audioService.play();
    }
  }
</script>

<div
  {hidden}
  class="hover:bg-muted/30 sm700:scroll-mb-(--footer-height-desktop) relative flex scroll-mt-2 scroll-mb-(--footer-height-mobile) items-center gap-2 rounded-md p-2 transition-colors [contain-intrinsic-block-size:auto_3.5rem] [content-visibility:auto] sm:gap-4 {isSelected
    ? 'bg-secondary/60'
    : ''}"
  role="group"
  aria-label={trackTitle}
  data-testid="track-item"
  data-track-row
  id="track-item-{track.id}"
>
  {#key coverUrl}
    <TrackCover
      url={coverUrl}
      thumbhash={track.cover_thumbhash}
      title={trackTitle}
    />
  {/key}

  <div class="flex min-w-0 flex-1 flex-col">
    <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <button
        type="button"
        data-track-play
        aria-label="{isSelected && isPlaying ? 'Pause' : 'Play'} {trackTitle}"
        title={trackTitle}
        class="focus-visible:after:ring-ring max-w-full cursor-pointer truncate text-left font-medium after:absolute after:inset-0 after:rounded-md focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset"
        onclick={playTrack}
        onkeydown={(event) => {
          if (event.repeat && event.key === "Enter") event.preventDefault();
        }}
      >
        {trackTitle}
      </button>
      {#each trackCategories as category (category)}
        <button
          type="button"
          class="border-border/70 text-muted-foreground hover:bg-muted/40 hover:text-foreground relative cursor-pointer rounded-full border px-1.5 py-0.5 text-[10px] leading-none transition-colors"
          onclick={() => trackStore.setCategoryFilter(category)}
          aria-label="Show {categoryLabels[category]} songs"
        >
          {categoryLabels[category]}
        </button>
      {/each}
    </div>
    <span class="text-muted-foreground truncate text-sm">
      <ArtistLinks artist={track.artist} />
    </span>

    {#if isSelected}
      <Slider
        value={currentTime ?? 0}
        label="Seek in {trackTitle}"
        onValueCommit={(value) => audioService?.endSeeking(value)}
        onpointerdown={(event) => {
          if (event.button === 0) audioService?.startSeeking();
        }}
        onValueChange={(value) => audioService?.seek(value)}
        max={duration || 100}
        step={1}
        thumbPositioning="exact"
        class="relative mt-1 w-full cursor-pointer"
        data-testid="track-progress-slider"
        {bufferedRanges}
      />
    {/if}
  </div>

  <span
    class="text-muted-foreground shrink-0 text-sm tabular-nums md:order-last"
  >
    {formatDuration(track.duration)}
  </span>

  <div class="track-actions text-muted-foreground relative flex shrink-0">
    <button
      type="button"
      class={actionClass}
      aria-label="Play next"
      title="Play next"
      onclick={() => trackStore.enqueue(track.id, "next")}
    >
      <ListStart class="size-5" />
    </button>
    <button
      type="button"
      class={actionClass}
      aria-label="Add to queue"
      title="Add to queue"
      onclick={() => trackStore.enqueue(track.id, "last")}
    >
      <ListPlus class="size-5" />
    </button>
    {#if $permissionsStore.can_write_music_files}
      <button
        type="button"
        class="{actionClass} max-md:hidden"
        aria-label="Edit track"
        title="Edit track"
        onclick={() => onEdit?.(track)}
      >
        <Pencil class="size-5" />
      </button>
    {/if}
  </div>
</div>

<style>
  @media (hover: hover) and (pointer: fine) {
    [data-track-row]:not(:hover, :has(:focus-visible)) .track-actions {
      opacity: 0;
    }
  }
</style>
