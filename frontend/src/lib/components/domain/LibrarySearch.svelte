<script lang="ts">
  import Search from "@lucide/svelte/icons/search";
  import Shuffle from "@lucide/svelte/icons/shuffle";
  import X from "@lucide/svelte/icons/x";
  import { Input } from "$lib/components/ui/input";
  import { trackStore } from "$lib/stores/trackStore";
  import {
    focusResult,
    matches,
    searchText,
    libraryIndexes,
  } from "$lib/trackSearch";

  let { onShowResults }: { onShowResults?: () => void } = $props();
  let input = $state<HTMLInputElement | null>(null);
  const shuffle = $derived($trackStore.searchShuffle);

  function clearSearch() {
    $searchText = "";
    input?.focus({ preventScroll: true });
  }

  function handleKey(event: KeyboardEvent) {
    if (
      event.isComposing ||
      event.shiftKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    )
      return;
    if (event.key === "Escape") {
      if (!$searchText && onShowResults) return;
      event.preventDefault();
      event.stopPropagation();
      if ($searchText) clearSearch();
      else input?.blur();
    } else if (event.key === "ArrowDown" || event.key === "Enter") {
      event.preventDefault();
      if (!($matches?.size ?? $libraryIndexes.length)) return;
      if (onShowResults) onShowResults();
      else focusResult();
    }
  }
</script>

<div class="border-border/30 space-y-2 border-b p-4">
  <div class="relative">
    <Search
      class="text-muted-foreground pointer-events-none absolute top-2.5 left-2.5 size-4"
    />
    <Input
      type="search"
      enterkeyhint="search"
      data-library-search
      aria-label="Search by title or artist"
      title="Search (/) · Browse songs (↓)"
      aria-keyshortcuts="/"
      placeholder="Title or artist"
      class="bg-muted/30 border-border/50 focus:border-accent/50 focus:ring-accent/20 px-8 [&::-webkit-search-cancel-button]:hidden"
      disabled={$trackStore.tracksLoading || !$trackStore.tracks.length}
      bind:ref={input}
      bind:value={$searchText}
      onkeydown={handleKey}
    />
    {#if $searchText}
      <button
        type="button"
        aria-label="Clear search"
        class="text-muted-foreground hover:text-foreground absolute top-0 right-0 grid size-9 cursor-pointer place-items-center rounded-md"
        onclick={clearSearch}
      >
        <X class="size-4" />
      </button>
    {/if}
  </div>
  {#if $matches}
    {@const count = $matches.size}
    <div class="flex flex-wrap items-center justify-between gap-1 text-xs">
      {#if onShowResults && count}
        <button
          type="button"
          class="text-accent cursor-pointer py-2"
          onclick={onShowResults}
        >
          Show {count}
          {count === 1 ? "song" : "songs"}
        </button>
      {:else}
        <span class="text-muted-foreground" role="status">
          {count}
          {count === 1 ? "song" : "songs"}
        </span>
      {/if}
      {#if count > 1}
        <button
          type="button"
          class="bg-secondary hover:bg-muted flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2 font-medium"
          onclick={() =>
            $matches && trackStore.shuffleResults($searchText.trim(), $matches)}
        >
          <Shuffle class="size-3.5" />
          Shuffle results
        </button>
      {/if}
    </div>
  {/if}
  {#if shuffle}
    <div class="text-accent flex items-center gap-2 text-xs">
      <span class="min-w-0 flex-1 truncate" role="status" title={shuffle.query}>
        Shuffling “{shuffle.query}”
      </span>
      <button
        type="button"
        class="shrink-0 cursor-pointer py-1 hover:underline"
        onclick={trackStore.stopSearchShuffle}
      >
        End shuffle
      </button>
    </div>
  {/if}
</div>
