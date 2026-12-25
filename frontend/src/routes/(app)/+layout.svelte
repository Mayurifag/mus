<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import type { Snippet } from "svelte";
  import type { Track } from "$lib/types";
  import { trackStore } from "$lib/stores/trackStore";
  import { focusResult, searchText } from "$lib/trackSearch";
  import { audioServiceStore } from "$lib/stores/audioServiceStore";
  import { permissionsStore } from "$lib/stores/permissionsStore";
  import PlayerFooter from "$lib/components/layout/PlayerFooter.svelte";
  import RightSidebar from "$lib/components/layout/RightSidebar.svelte";
  import DownloadReviewModal from "$lib/components/domain/DownloadReviewModal.svelte";
  import { fetchTracks } from "$lib/services/trackClient";
  import { fetchPermissions } from "$lib/services/systemClient";
  import { fetchPlayerState } from "$lib/services/playerClient";
  import { initEventHandlerService } from "$lib/services/eventHandlerService";
  import { AudioService } from "$lib/services/AudioService";
  import {
    getNextTrackForPreload,
    StreamPreloadService,
  } from "$lib/services/streamPreloadService";
  import {
    restorePlayerState,
    savePlayerState,
  } from "$lib/services/playerStateService";
  import { Dialog as Sheet } from "bits-ui";
  import { Toaster } from "svelte-sonner";

  let startX = $state<number | null>(null);
  let startY = $state<number | null>(null);
  const SWIPE_THRESHOLD = 50;
  const EDGE_THRESHOLD = 30;

  let { children }: { children: Snippet } = $props();

  let audio: HTMLAudioElement;
  let streamPreloader = $state<StreamPreloadService | undefined>(undefined);
  let sheetOpen = $state(false);
  let focusResults = false;
  let isPlaying = $state(false);
  let canSaveOnHide = false;
  let lastCurrentTrack: Track | null = null;
  let lastPlayRequestId = 0;

  function initializeAudioService(): AudioService {
    const audioService = new AudioService(audio);
    lastPlayRequestId = $trackStore.playRequestId;
    streamPreloader = new StreamPreloadService();
    audioServiceStore.set(audioService);
    return audioService;
  }

  onMount(() => {
    let mounted = true;
    let closeEvents: (() => void) | undefined;
    void fetchPermissions().then((permissions) => {
      if (mounted) permissionsStore.set(permissions);
    });

    void Promise.all([fetchTracks(), fetchPlayerState()])
      .then(([{ tracks, etag }, playerState]) => {
        if (!mounted) return;
        trackStore.setTracks(tracks, etag);
        const audioService = initializeAudioService();
        if (!playerState) return;
        const restoredTrackId = restorePlayerState(
          audioService,
          tracks,
          playerState,
        );
        lastCurrentTrack =
          tracks.find((track) => track.id === restoredTrackId) ?? null;
        canSaveOnHide = true;
      })
      .catch((error) => {
        if (!mounted) return;
        console.error("Failed to load initial app data", error);
        trackStore.setTracks([]);
        initializeAudioService();
      })
      .finally(() => {
        if (!mounted) return;
        closeEvents = initEventHandlerService();
        document.addEventListener("visibilitychange", handleVisibilityChange);
      });

    return () => {
      mounted = false;
      closeEvents?.();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  });

  onDestroy(() => {
    searchText.set("");

    const audioService = $audioServiceStore;
    if (audioService) {
      audioService.destroy();
      audioServiceStore.set(undefined);
    }

    streamPreloader?.destroy();
  });

  function handleVisibilityChange() {
    const audioService = $audioServiceStore;
    if (
      canSaveOnHide &&
      document.visibilityState === "hidden" &&
      audioService
    ) {
      savePlayerState(
        audioService,
        $trackStore.currentTrack,
        $trackStore.is_shuffle,
      );
    }
  }

  $effect(() => {
    const audioService = $audioServiceStore;
    if (!audioService) return;

    let wasPlaying = false;
    return audioService.isPlayingStore.subscribe((value) => {
      if (value) canSaveOnHide = true;
      if (wasPlaying && !value) {
        savePlayerState(
          audioService,
          $trackStore.currentTrack,
          $trackStore.is_shuffle,
        );
      }

      wasPlaying = value;
      isPlaying = value;
    });
  });

  $effect(() => {
    const audioService = $audioServiceStore;
    if (!audioService) return;
    const { currentTrack, playRequestId, is_shuffle } = $trackStore;
    const requested = playRequestId !== lastPlayRequestId;
    if (currentTrack === lastCurrentTrack && !requested) return;
    const shouldAutoPlay = isPlaying || requested;
    const replay =
      requested && currentTrack && currentTrack.id === lastCurrentTrack?.id;
    if (currentTrack !== lastCurrentTrack) {
      audioService.updateAudioSource(currentTrack, shouldAutoPlay);
    }
    if (replay) {
      audioService.setTime(0);
      audioService.play();
    }
    if (shouldAutoPlay) savePlayerState(audioService, currentTrack, is_shuffle);
    lastCurrentTrack = currentTrack;
    lastPlayRequestId = playRequestId;
  });

  function updateStreamPreload(canStart: boolean) {
    streamPreloader?.update(
      $trackStore.currentTrack,
      getNextTrackForPreload($trackStore),
      canStart,
    );
  }

  $effect(() => {
    updateStreamPreload(
      isPlaying && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA,
    );
  });

  $effect(() => {
    const audioService = $audioServiceStore;
    if ($trackStore.currentTrack && audioService && isPlaying) {
      const interval = setInterval(() => {
        savePlayerState(
          audioService,
          $trackStore.currentTrack,
          $trackStore.is_shuffle,
        );
      }, 5000);
      return () => clearInterval(interval);
    }
  });

  function handleTouchStart(event: TouchEvent) {
    if (window.innerWidth >= 1000) return;
    startX = event.touches[0].clientX;
    startY = event.touches[0].clientY;
  }

  function handleTouchEnd(event: TouchEvent) {
    if (window.innerWidth >= 1000 || startX === null || startY === null) return;

    const touchStartX = startX;
    const deltaX = event.changedTouches[0].clientX - startX;
    const deltaY = Math.abs(event.changedTouches[0].clientY - startY);
    startX = null;
    startY = null;

    if (Math.abs(deltaX) < SWIPE_THRESHOLD || deltaY > Math.abs(deltaX)) {
      return;
    }

    if (
      deltaX < -SWIPE_THRESHOLD &&
      touchStartX > window.innerWidth - EDGE_THRESHOLD &&
      !sheetOpen
    ) {
      sheetOpen = true;
    }
  }
</script>

<Sheet.Root bind:open={sheetOpen}>
  <main
    class="desktop:pr-64 sm700:pb-[calc(var(--footer-height-desktop)+1rem)] min-h-screen overflow-x-clip pr-0 pb-[calc(var(--footer-height-mobile)+1rem)]"
    style="overscroll-behavior-y: contain; padding-top: var(--safe-area-inset-top);"
    ontouchstart={handleTouchStart}
    ontouchend={handleTouchEnd}
  >
    <div class="desktop:p-4 py-4">
      {@render children()}
    </div>
  </main>

  <Toaster
    position="top-right"
    theme="dark"
    class="toaster group"
    duration={4000}
    toastOptions={{
      classes: {
        toast:
          "group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
        description: "group-[.toast]:text-muted-foreground",
        actionButton:
          "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
        cancelButton:
          "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
      },
    }}
  />
  <DownloadReviewModal />

  <aside
    class="desktop:block fixed top-0 right-0 bottom-[var(--footer-height-desktop)] hidden w-64"
    style="padding-top: var(--safe-area-inset-top); padding-right: var(--safe-area-inset-right);"
  >
    <RightSidebar />
  </aside>

  <Sheet.Portal>
    <Sheet.Overlay
      class="bg-background/80 fixed inset-0 z-50 backdrop-blur-sm"
    />
    <Sheet.Content
      aria-label="Library menu"
      onCloseAutoFocus={(event) => {
        if (!focusResults) return;
        focusResults = false;
        event.preventDefault();
        focusResult();
      }}
      class="bg-background fixed inset-y-0 right-0 z-50 h-full w-64 border-l pt-(--safe-area-inset-top) pb-(--safe-area-inset-bottom) shadow-lg"
    >
      <RightSidebar
        onShowResults={() => {
          focusResults = true;
          sheetOpen = false;
        }}
      />
    </Sheet.Content>
  </Sheet.Portal>

  <PlayerFooter
    audioService={$audioServiceStore}
    onToggleMenu={() => (sheetOpen = !sheetOpen)}
  />

  <audio
    bind:this={audio}
    onplaying={() => updateStreamPreload(!audio.paused)}
    preload="none"
    id="mus-audio-element"
    class="hidden"
  ></audio>
</Sheet.Root>
