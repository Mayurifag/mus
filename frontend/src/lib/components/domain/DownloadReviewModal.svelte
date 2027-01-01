<script lang="ts">
  import { confirmDownload } from "$lib/services/downloadClient";
  import { downloadStore } from "$lib/stores/downloadStore";
  import LazyTrackMetadataModal from "./LazyTrackMetadataModal.svelte";

  let open = $state(false);
  const isAwaitingReview = $derived($downloadStore.state === "awaiting_review");

  $effect(() => {
    if (isAwaitingReview) open = true;
  });

  $effect(() => {
    if ($downloadStore.state !== "completed" || $downloadStore.pending) return;
    const timeout = setTimeout(downloadStore.reset, 2000);
    return () => clearTimeout(timeout);
  });

  async function confirm(
    title: string,
    artist: string,
    tags: string[],
    artworkUrl?: string,
  ) {
    const url = $downloadStore.url;
    if (!url) throw new Error("Missing download URL");
    downloadStore.beginConfirmation();
    try {
      await confirmDownload(url, title, artist, artworkUrl, tags);
      downloadStore.confirm(url);
      open = false;
    } catch (error) {
      downloadStore.cancelConfirmation(open);
      throw error;
    }
  }

  function close() {
    if (!$downloadStore.pending && $downloadStore.state === "awaiting_review")
      downloadStore.reset();
    open = false;
  }
</script>

{#if isAwaitingReview || open}
  <LazyTrackMetadataModal
    bind:open
    suggestedTitle={$downloadStore.title ?? undefined}
    suggestedArtist={$downloadStore.artist ?? undefined}
    suggestedTags={$downloadStore.tags}
    sourceDuration={$downloadStore.duration}
    coverDataUrl={$downloadStore.thumbnailUrl}
    onDownloadConfirm={confirm}
    onClose={close}
  />
{/if}
