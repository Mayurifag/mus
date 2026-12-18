<script lang="ts">
  import {
    artistCountsStore,
    selectedArtistStore,
  } from "$lib/stores/trackStore";
  import { selectArtistFilter } from "$lib/utils/artistFilterNavigation";
  import { parseArtists } from "$lib/utils/formatters";
  import { artistName as canonicalArtist } from "$lib/artistAliases";

  let {
    artist,
    class: className = "",
  }: {
    artist: string;
    class?: string;
  } = $props();

  const artists = $derived([...new Set(parseArtists(artist))]);
</script>

{#if artists.length > 0}
  {#each artists as artistName, index (artistName)}
    {@const canonical = canonicalArtist(artistName)}
    {#if $selectedArtistStore !== canonical && ($artistCountsStore[canonical] ?? 0) > 1}
      <button
        type="button"
        class="hover:text-accent focus-visible:ring-accent relative max-w-full cursor-pointer truncate rounded-sm align-bottom underline-offset-2 transition-colors hover:underline focus-visible:ring-1 focus-visible:outline-none {className}"
        title="Show {artistName} songs"
        aria-label="Show {artistName} songs"
        onclick={() => selectArtistFilter(canonical)}
      >
        {artistName}
      </button>
    {:else}
      <span class={className}>{artistName}</span>
    {/if}{#if index < artists.length - 1},&nbsp;
    {/if}
  {/each}
{:else}
  <span class={className}>Unknown Artist</span>
{/if}
