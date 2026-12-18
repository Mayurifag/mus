<script lang="ts">
  import type { ArtworkSearchResult, AudioCut, Track } from "$lib/types";
  import { onDestroy, onMount } from "svelte";
  import * as Dialog from "$lib/components/ui/dialog";
  import { updateTrack, deleteTrack } from "$lib/services/trackClient";
  import { preloadArtworkSearch } from "$lib/services/artworkClient";
  import { trackUpdatesConnectionStatus } from "$lib/services/trackEventsClient";
  import { toast } from "svelte-sonner";
  import { permissionsStore } from "$lib/stores/permissionsStore";
  import { tracksStore } from "$lib/stores/trackStore";
  import { parseArtists } from "$lib/utils/formatters";
  import { categoryLabels, categoryNames } from "$lib/utils/categoryMarkers";
  import { Checkbox } from "$lib/components/ui/checkbox";
  import { Button } from "$lib/components/ui/button";
  import Save from "@lucide/svelte/icons/save";
  import Trash2 from "@lucide/svelte/icons/trash-2";

  import ArtworkSearchModal from "./ArtworkSearchModal.svelte";
  import TrackMetadataForm from "./TrackMetadataForm.svelte";
  import TrackCutEditor from "./TrackCutEditor.svelte";
  import {
    artistCreditCounts,
    buildTrackUpdatePayload,
    existingTitleSuggestions,
    formatArtistString,
    previewFilename,
    type ArtistRow,
  } from "./trackMetadataForm";

  let {
    open = $bindable(),
    track,
    suggestedTitle,
    suggestedArtist,
    suggestedTags = [],
    sourceDuration,
    coverDataUrl,
    onDownloadConfirm,
    onClose,
  }: {
    open: boolean;
    track?: Track;
    suggestedTitle?: string;
    suggestedArtist?: string;
    suggestedTags?: string[];
    sourceDuration?: number | null;
    coverDataUrl?: string | null;
    onDownloadConfirm?: (
      title: string,
      artist: string,
      tags: string[],
      artworkUrl?: string,
    ) => Promise<void>;
    onClose?: () => void;
  } = $props();

  let confirmDeleteOpen = $state(false);
  let isSaving = $state(false);
  let artworkSearchOpen = $state(false);
  let selectedArtwork = $state<ArtworkSearchResult | null>(null);
  let cancelArtworkPreload: (() => void) | null = null;
  let title = $state("");
  let renameFile = $state(true);
  let artistIdCounter = 0;
  let artists = $state<ArtistRow[]>([]);
  let selectedTags = $state<string[]>([]);
  let cut = $state<AudioCut | null>(null);
  let cutValid = $state(true);

  const generatedFilename = $derived(
    previewFilename(artists, title, track?.filename),
  );
  const filenameBytes = $derived(
    new TextEncoder().encode(generatedFilename).length,
  );
  const isFilenameTooLong = $derived(filenameBytes > 255);
  const hasSourceDuration = $derived(
    typeof sourceDuration === "number" &&
      Number.isFinite(sourceDuration) &&
      sourceDuration > 0,
  );
  const currentArtistString = $derived(formatArtistString(artists));
  const artistCounts = $derived(track ? {} : artistCreditCounts($tracksStore));
  const originalTags = $derived(
    (track?.tags ?? [])
      .map((tag) => tag.name)
      .filter((tag) => categoryNames.includes(tag)),
  );
  const tagsChanged = $derived(
    selectedTags.length !== originalTags.length ||
      selectedTags.some((tag) => !originalTags.includes(tag)),
  );
  const updatePayload = $derived({
    ...buildTrackUpdatePayload({
      track,
      title,
      artist: currentArtistString,
      renameFile,
      filename: generatedFilename,
      artworkUrl: selectedArtwork?.image_url,
    }),
    ...(track && tagsChanged ? { tags: selectedTags } : {}),
    ...(cut ? { remove_section: cut } : {}),
  });
  const isFormValid = $derived(
    title.trim().length > 0 &&
      !!artists[0]?.value.trim() &&
      (track ? !renameFile || !isFilenameTooLong : !isFilenameTooLong),
  );
  const hasSavableChanges = $derived(
    isFormValid &&
      cutValid &&
      (!track || Object.keys(updatePayload).length > 0),
  );
  const downloadUnavailable = $derived(
    !track && $trackUpdatesConnectionStatus !== "connected",
  );
  const saveTitle = $derived(
    !isFormValid
      ? "Please fill in required fields (title and primary artist)"
      : !cutValid
        ? "Confirm or discard the audio cut before saving"
        : !hasSavableChanges
          ? "No changes to save"
          : "Save",
  );

  const fallbackArtworkUrl = $derived.by(() => {
    if (track) return track.has_cover ? track.cover_original_url : null;
    return coverDataUrl ?? null;
  });

  const fallbackArtworkAlt = $derived.by(() => {
    if (track) return track.has_cover ? "Track cover" : "No cover";
    if (coverDataUrl) return "Track thumbnail";
    return "No cover";
  });

  function artistRows(value: string | undefined) {
    const artistList = parseArtists(value ?? "");
    return (artistList.length ? artistList : [""]).map((value) => ({
      id: artistIdCounter++,
      value,
    }));
  }

  function resetState() {
    selectedArtwork = null;
    renameFile = !!track;
    if (track) {
      title = track.title;
      artists = artistRows(track.artist);
      selectedTags = track.tags
        .map((tag) => tag.name)
        .filter((tag) => categoryNames.includes(tag));
    } else {
      title = suggestedTitle ?? "";
      artists = artistRows(suggestedArtist);
      selectedTags = suggestedTags.filter((tag) => categoryNames.includes(tag));
    }
  }

  onMount(() => {
    resetState();
    if (track) {
      cancelArtworkPreload = preloadArtworkSearch({
        title: track.title,
        artist: track.artist,
      });
    }
  });

  onDestroy(() => {
    cancelArtworkPreload?.();
    artworkSearchOpen = false;
  });

  function handleOpenChange(newOpen: boolean) {
    if (!newOpen) closeModal();
  }

  function hideModal() {
    artworkSearchOpen = false;
    open = false;
  }

  function closeModal() {
    if (!open) return;
    cancelArtworkPreload?.();
    hideModal();
    onClose?.();
  }

  function addArtist() {
    artists.push({ id: artistIdCounter++, value: "" });
  }

  function removeArtist(id: number) {
    if (artists.length > 1) {
      artists = artists.filter((artist) => artist.id !== id);
    }
  }

  async function handleSave() {
    if (!hasSavableChanges || isSaving || downloadUnavailable) return;
    if (track) {
      await handleUpdate();
    } else {
      await handleDownloadConfirm();
    }
  }

  async function handleDownloadConfirm() {
    if (!onDownloadConfirm) return;

    isSaving = true;
    try {
      await onDownloadConfirm(
        title,
        currentArtistString,
        selectedTags,
        selectedArtwork?.image_url,
      );
      hideModal();
    } catch (error) {
      console.error("Error confirming download:", error);
      toast.error("Failed to start download");
    } finally {
      isSaving = false;
    }
  }

  async function handleUpdate() {
    if (!track) return;

    isSaving = true;
    try {
      const result = await updateTrack(track.id, updatePayload);
      if (result.status === "queued") {
        toast.info("Updating track...");
      }
      closeModal();
    } catch (error) {
      console.error("Error updating track:", error);
      toast.error("Failed to update track");
    } finally {
      isSaving = false;
    }
  }

  async function handleDelete() {
    if (!track || isSaving) return;

    isSaving = true;
    try {
      await deleteTrack(track.id);
      confirmDeleteOpen = false;
      closeModal();
    } catch (error) {
      console.error("Error deleting track:", error);
      toast.error(
        error instanceof Error ? error.message : "Failed to delete track",
      );
    } finally {
      isSaving = false;
    }
  }
</script>

<Dialog.Root {open} onOpenChange={handleOpenChange}>
  <Dialog.Content
    class="max-h-[95vh] overflow-y-auto sm:max-w-[700px] lg:max-w-[1000px]"
  >
    <Dialog.Title class="sr-only">
      {track ? "Edit track" : "Add track"}
    </Dialog.Title>
    <fieldset disabled={isSaving} class="min-w-0" aria-label="Track details">
      <TrackMetadataForm
        {track}
        {sourceDuration}
        {artistCounts}
        titleSuggestions={track
          ? []
          : existingTitleSuggestions(
              title,
              artists,
              sourceDuration,
              $tracksStore,
            )}
        bind:title
        bind:renameFile
        bind:artists
        {generatedFilename}
        {filenameBytes}
        {isFilenameTooLong}
        {isFormValid}
        {selectedArtwork}
        {fallbackArtworkUrl}
        {fallbackArtworkAlt}
        onOpenArtwork={() => (artworkSearchOpen = true)}
        onAddArtist={addArtist}
        onRemoveArtist={removeArtist}
      />
    </fieldset>

    {#if !track}
      <div class="text-muted-foreground space-y-1 text-sm" role="note">
        <p>
          Review artist credits and recording markers such as Acoustic or Live.
        </p>
        {#if artists.filter((artist) => artist.value.trim()).length > 1}
          <p>
            Multiple credits may include other contributors; check each one.
          </p>
        {/if}
        {#if hasSourceDuration}
          <p>Similar durations do not prove recordings are the same.</p>
        {:else}
          <p>
            Source duration is unavailable; check the recording version
            manually.
          </p>
        {/if}
      </div>
      {#if downloadUnavailable}
        <p class="text-muted-foreground text-sm" role="status">
          Waiting for live updates before starting the download.
        </p>
      {/if}
    {/if}

    <fieldset disabled={isSaving} class="space-y-2">
      <legend class="text-sm font-medium">Categories</legend>
      <div class="flex flex-wrap gap-4">
        {#each categoryNames as tag (tag)}
          <div class="flex items-center gap-2">
            <Checkbox
              id="{track ? 'track' : 'download'}-category-{tag}"
              checked={selectedTags.includes(tag)}
              onCheckedChange={(checked) => {
                selectedTags = checked
                  ? [...selectedTags, tag]
                  : selectedTags.filter((value) => value !== tag);
              }}
            />
            <label
              for="{track ? 'track' : 'download'}-category-{tag}"
              class="text-sm"
            >
              {categoryLabels[tag]}
            </label>
          </div>
        {/each}
      </div>
    </fieldset>

    {#if track && $permissionsStore.can_write_music_files}
      <TrackCutEditor
        {track}
        onChange={(nextCut, valid) => {
          cut = nextCut;
          cutValid = valid;
        }}
        disabled={isSaving}
      />
    {/if}

    <Dialog.Footer class="!justify-between">
      <div class="mr-auto">
        {#if track && $permissionsStore.can_write_music_files}
          <Button
            variant="outline"
            size="sm"
            onclick={() => (confirmDeleteOpen = true)}
            disabled={isSaving}
            title="Delete track"
            class="border-destructive/20 text-destructive hover:bg-destructive hover:text-destructive-foreground"
          >
            <Trash2 class="mr-2 h-4 w-4" />
            Delete
          </Button>
        {/if}
      </div>

      <div class="flex gap-2">
        <Button
          variant="outline"
          onclick={closeModal}
          class="cursor-pointer"
          disabled={isSaving}
        >
          Cancel
        </Button>
        <Button
          onclick={handleSave}
          variant={cut ? "destructive" : "default"}
          disabled={!hasSavableChanges || isSaving || downloadUnavailable}
          class="cursor-pointer"
          title={downloadUnavailable ? "Waiting for live updates" : saveTitle}
        >
          {#if isSaving}
            Saving...
          {:else}
            <Save class="mr-2 h-4 w-4" />
            {cut ? "Save & cut" : "Save"}
          {/if}
        </Button>
      </div>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<ArtworkSearchModal
  bind:open={artworkSearchOpen}
  {title}
  artist={currentArtistString}
  selectedUrl={selectedArtwork?.image_url ?? null}
  onSelect={(result) => (selectedArtwork = result)}
/>

<Dialog.Root bind:open={confirmDeleteOpen}>
  <Dialog.Content class="sm:max-w-[425px]">
    <Dialog.Header>
      <Dialog.Title>Are you sure?</Dialog.Title>
      <Dialog.Description>
        This action cannot be undone. This will permanently delete the track
        from your library and remove the associated files from your system.
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (confirmDeleteOpen = false)}>
        Cancel
      </Button>
      <Button variant="destructive" onclick={handleDelete} disabled={isSaving}>
        Delete
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
