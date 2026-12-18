<script lang="ts">
  import { Slider } from "$lib/components/ui/slider";
  import type { AudioService } from "$lib/services/AudioService";
  import type { TimeRange } from "$lib/types";
  import { formatDuration } from "$lib/utils/formatters";

  let {
    audioService,
    currentTime,
    duration,
    bufferedRanges,
    disabled,
    wrapperClass,
  }: {
    audioService?: AudioService;
    currentTime: number;
    duration: number;
    bufferedRanges: TimeRange[];
    disabled: boolean;
    wrapperClass: string;
  } = $props();
</script>

<div class="flex w-full items-center space-x-2 {wrapperClass}">
  <span class="text-muted-foreground w-10 text-right text-xs">
    {formatDuration(currentTime)}
  </span>
  <Slider
    label="Playback position"
    value={currentTime}
    onValueCommit={(value) => audioService?.endSeeking(value)}
    onpointerdown={(event) => {
      if (event.button === 0) audioService?.startSeeking();
    }}
    onValueChange={(value) => audioService?.seek(value)}
    max={duration || 100}
    step={1}
    class="flex-1 cursor-pointer"
    {disabled}
    {bufferedRanges}
  />
  <span class="text-muted-foreground w-10 text-xs">
    {formatDuration(duration)}
  </span>
</div>
