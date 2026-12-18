<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Slider } from "$lib/components/ui/slider";
  import type { AudioService } from "$lib/services/AudioService";
  import Volume2 from "@lucide/svelte/icons/volume-2";
  import VolumeX from "@lucide/svelte/icons/volume-x";

  let {
    audioService,
    isMuted,
    volumeValue,
    wrapperClass,
    buttonClass,
    iconClass,
  }: {
    audioService?: AudioService;
    isMuted: boolean;
    volumeValue: number;
    wrapperClass: string;
    buttonClass: string;
    iconClass: string;
  } = $props();
</script>

<Button
  variant="ghost"
  size="icon"
  class="icon-glow-effect {buttonClass}"
  onclick={() => audioService?.toggleMute()}
  aria-label={isMuted ? "Unmute" : "Mute"}
  aria-keyshortcuts="M"
  title="Mute or unmute (M)"
>
  {#if isMuted}
    <VolumeX class={iconClass} />
  {:else}
    <Volume2 class={iconClass} />
  {/if}
</Button>

<div class="group/volume relative cursor-pointer {wrapperClass}">
  <Slider
    label="Volume control"
    value={volumeValue}
    onValueChange={(value) => audioService?.setVolume(value)}
    max={1}
    step={0.01}
    class="w-full"
  />
  <div
    class="bg-popover text-popover-foreground pointer-events-none absolute -top-7 left-1/2 hidden -translate-x-1/2 rounded px-2 py-1 text-xs font-medium group-focus-within/volume:block group-hover/volume:block"
  >
    {isMuted ? 0 : Math.round(volumeValue * 100)}%
  </div>
</div>
