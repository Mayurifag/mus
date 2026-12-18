<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { trackStore } from "$lib/stores/trackStore";
  import type { AudioService } from "$lib/services/AudioService";
  import Play from "@lucide/svelte/icons/play";
  import Pause from "@lucide/svelte/icons/pause";
  import SkipBack from "@lucide/svelte/icons/skip-back";
  import SkipForward from "@lucide/svelte/icons/skip-forward";
  import Shuffle from "@lucide/svelte/icons/shuffle";
  import Repeat from "@lucide/svelte/icons/repeat";
  import Repeat1 from "@lucide/svelte/icons/repeat-1";

  let {
    audioService,
    isPlaying,
    isRepeat,
    buttonClass,
    playButtonClass,
    iconClass,
    playIconClass,
    repeatSecond = false,
  }: {
    audioService?: AudioService;
    isPlaying: boolean;
    isRepeat: boolean;
    buttonClass: string;
    playButtonClass: string;
    iconClass: string;
    playIconClass: string;
    repeatSecond?: boolean;
  } = $props();

  function togglePlay(): void {
    if (!audioService) return;

    if (isPlaying) {
      audioService.pause();
    } else {
      audioService.play();
    }
  }
</script>

{#snippet repeatButton()}
  <Button
    variant="ghost"
    size="icon"
    class="icon-glow-effect {buttonClass} {isRepeat ? 'bg-accent/10' : ''}"
    onclick={() => audioService?.toggleRepeat()}
    aria-label="Toggle Repeat"
    aria-keyshortcuts="R"
    title="Toggle repeat (R)"
    aria-pressed={isRepeat}
  >
    {#if isRepeat}
      <Repeat1 class="text-accent {iconClass}" />
    {:else}
      <Repeat class={iconClass} color="currentColor" />
    {/if}
  </Button>
{/snippet}

<Button
  variant="ghost"
  size="icon"
  class="icon-glow-effect {buttonClass} {$trackStore.is_shuffle
    ? 'bg-accent/10'
    : ''}"
  onclick={trackStore.toggleShuffle}
  aria-label="Toggle Shuffle"
  aria-keyshortcuts="S"
  title="Toggle library shuffle (S)"
  aria-pressed={$trackStore.is_shuffle}
>
  <Shuffle class="{iconClass} {$trackStore.is_shuffle ? 'text-accent' : ''}" />
</Button>

{#if repeatSecond}
  {@render repeatButton()}
{/if}

<Button
  variant="ghost"
  size="icon"
  class="icon-glow-effect {buttonClass}"
  onclick={() => trackStore.previousTrack(isPlaying)}
  aria-label="Previous Track"
  aria-keyshortcuts="ArrowLeft"
  title="Previous track (←)"
  disabled={!$trackStore.currentTrack}
>
  <SkipBack class={iconClass} />
</Button>

<Button
  variant="ghost"
  size="icon"
  class="icon-glow-effect {playButtonClass}"
  onclick={togglePlay}
  aria-label={isPlaying ? "Pause" : "Play"}
  aria-keyshortcuts="Space K"
  title="Play or pause (Space / K)"
  disabled={!$trackStore.currentTrack}
>
  {#if isPlaying}
    <Pause class={playIconClass} />
  {:else}
    <Play class={playIconClass} />
  {/if}
</Button>

<Button
  variant="ghost"
  size="icon"
  class="icon-glow-effect {buttonClass}"
  onclick={() => trackStore.nextTrack(isPlaying)}
  aria-label="Next Track"
  aria-keyshortcuts="ArrowRight"
  title="Next track (→)"
  disabled={!$trackStore.currentTrack && !$trackStore.queue.length}
>
  <SkipForward class={iconClass} />
</Button>

{#if !repeatSecond}
  {@render repeatButton()}
{/if}
