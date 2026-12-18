<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { trackStore } from "$lib/stores/trackStore";
  import type { AudioService } from "$lib/services/AudioService";
  import type { TimeRange } from "$lib/types";
  import Menu from "@lucide/svelte/icons/menu";
  import CurrentTrackInfo from "$lib/components/layout/player/CurrentTrackInfo.svelte";
  import PlaybackControls from "$lib/components/layout/player/PlaybackControls.svelte";
  import ProgressControl from "$lib/components/layout/player/ProgressControl.svelte";
  import VolumeControl from "$lib/components/layout/player/VolumeControl.svelte";

  let {
    audioService,
    onToggleMenu,
  }: {
    audioService?: AudioService;
    onToggleMenu?: () => void;
  } = $props();
  let volumeValue = $state(1);
  let isPlaying = $state(false);
  let isMuted = $state(false);
  let currentTime = $state(0);
  let duration = $state(0);
  let isRepeat = $state(false);
  let bufferedRanges = $state<TimeRange[]>([]);

  $effect(() => {
    if (!audioService) return;
    const unsubscribers = [
      audioService.isPlayingStore.subscribe((value) => (isPlaying = value)),
      audioService.isMutedStore.subscribe((value) => (isMuted = value)),
      audioService.currentTimeStore.subscribe((value) => (currentTime = value)),
      audioService.durationStore.subscribe((value) => (duration = value)),
      audioService.volumeStore.subscribe((value) => (volumeValue = value)),
      audioService.isRepeatStore.subscribe((value) => (isRepeat = value)),
      audioService.currentBufferedRangesStore.subscribe(
        (value) => (bufferedRanges = value),
      ),
    ];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  });
</script>

{#snippet progress(wrapperClass: string)}
  {#key $trackStore.currentTrackId}
    <ProgressControl
      {audioService}
      {currentTime}
      {duration}
      {bufferedRanges}
      disabled={!$trackStore.currentTrack}
      {wrapperClass}
    />
  {/key}
{/snippet}

<div
  data-player-footer
  class="bg-overlay sm700:h-[var(--footer-height-desktop)] fixed right-0 bottom-0 left-0 z-50 h-[var(--footer-height-mobile)] border-t"
  style="padding-bottom: var(--safe-area-inset-bottom); padding-left: var(--safe-area-inset-left); padding-right: var(--safe-area-inset-right);"
>
  <div class="bg-overlay text-card-foreground relative h-full">
    <div
      class="sm700:hidden flex h-[var(--footer-height-mobile)] flex-col gap-2 p-3"
    >
      <div class="flex w-full items-center justify-center gap-4">
        <PlaybackControls
          {audioService}
          {isPlaying}
          {isRepeat}
          buttonClass="h-12 w-12"
          playButtonClass="h-14 w-14"
          iconClass="h-6 w-6"
          playIconClass="h-7 w-7"
        />
      </div>

      <div class="flex w-full items-center justify-center gap-3">
        <VolumeControl
          {audioService}
          {isMuted}
          {volumeValue}
          wrapperClass="w-32 flex-shrink-0"
          buttonClass="h-12 w-12 flex-shrink-0"
          iconClass="h-6 w-6"
        />
      </div>

      {@render progress("gap-3 px-4")}

      <CurrentTrackInfo track={$trackStore.currentTrack} mobile />
      <div class="flex-1"></div>
    </div>

    <div class="sm700:block relative hidden h-[var(--footer-height-desktop)]">
      <div
        class="desktop:right-[calc(50%+14rem+1.5rem)] absolute inset-y-0 right-[calc(50%+11rem+0.5rem)] left-0 flex min-w-0 items-center"
      >
        <CurrentTrackInfo track={$trackStore.currentTrack} />
      </div>

      <div
        class="desktop:w-[28rem] desktop:justify-center desktop:py-0 sm700:w-[22rem] absolute top-0 left-1/2 flex h-full -translate-x-1/2 flex-col items-center justify-around py-1"
      >
        <div
          class="desktop:space-x-2 flex w-full items-center justify-center space-x-2"
        >
          <PlaybackControls
            {audioService}
            {isPlaying}
            {isRepeat}
            buttonClass="h-9 w-9"
            playButtonClass="h-12 w-12"
            iconClass="h-5 w-5"
            playIconClass="h-7 w-7"
            repeatSecond
          />
          <VolumeControl
            {audioService}
            {isMuted}
            {volumeValue}
            wrapperClass="w-24"
            buttonClass="h-9 w-9"
            iconClass="h-5 w-5"
          />
        </div>

        {@render progress("desktop:mt-2 mb-2 w-full")}
      </div>
    </div>
    <Button
      variant="ghost"
      size="icon"
      class="icon-glow-effect desktop:hidden absolute top-1/2 right-3 size-11 -translate-y-1/2"
      onclick={onToggleMenu}
      data-library-menu
      aria-label="Open menu"
    >
      <Menu class="size-5" />
      {#if $trackStore.queue.length}
        <span
          class="bg-accent text-accent-foreground absolute top-0 right-0 min-w-4 rounded-full px-1 text-[11px] leading-4"
        >
          {$trackStore.queue.length}
        </span>
      {/if}
    </Button>
    <span class="sr-only" aria-live="polite">
      {#if $trackStore.queue.length}
        {$trackStore.queue.length} in queue. Next: {$trackStore.queue[0].title}
      {:else}
        Queue empty
      {/if}
    </span>
  </div>
</div>
