<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import type { Snippet } from "svelte";
  import type { Track } from "$lib/types";
  import { trackStore } from "$lib/stores/trackStore";
  import { audioServiceStore } from "$lib/stores/audioServiceStore";
  import { permissionsStore } from "$lib/stores/permissionsStore";
  import PlayerFooter from "$lib/components/layout/PlayerFooter.svelte";
  import RightSidebar from "$lib/components/layout/RightSidebar.svelte";
  import DownloadReviewModal from "$lib/components/domain/DownloadReviewModal.svelte";
  import { fetchTracks } from "$lib/services/trackClient";
  import { fetchPermissions } from "$lib/services/systemClient";
  import { fetchPlayerState } from "$lib/services/playerClient";
  import { closeTrackUpdateEvents } from "$lib/services/trackEventsClient";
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
  import { updateEffectStats } from "$lib/utils/monitoredEffect";
  import * as Sheet from "$lib/components/ui/sheet";
  import { browser } from "$app/env";
  import { Toaster } from "$lib/components/ui/sonner";

  // Touch handling for swipe gestures
  let startX = $state<number | null>(null);
  let startY = $state<number | null>(null);
  const SWIPE_THRESHOLD = 50; // Minimum distance for swipe
  const EDGE_THRESHOLD = 30; // Distance from edge to detect edge swipe

  let { children }: { children: Snippet } = $props();

  let audio: HTMLAudioElement;
  let audioService = $state<AudioService | undefined>(undefined);
  let streamPreloader = $state<StreamPreloadService | undefined>(undefined);
  let eventSource = $state<EventSource | null>(null);
  let sheetOpen = $state(false);
  let isPlaying = $state(false);
  let lastCurrentTrack: Track | null = null;
  let lastPlayRequestId = 0;

  function initializeAudioService() {
    if (audio) {
      audioService = new AudioService(audio);
      streamPreloader = new StreamPreloadService(audioService.supportsOpus);
      audioServiceStore.set(audioService);
    }
  }

  function setupEventListeners() {
    eventSource = initEventHandlerService();

    if (browser) {
      document.body.addEventListener("toggle-sheet", handleToggleMenu);
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
  }

  onMount(() => {
    let mounted = true;
    void fetchPermissions().then((permissions) => {
      if (mounted) permissionsStore.set(permissions);
    });

    void Promise.all([fetchTracks(), fetchPlayerState()])
      .then(([tracks, playerState]) => {
        if (!mounted) return;
        trackStore.setTracks(tracks);
        initializeAudioService();
        const restoredTrackId = restorePlayerState(
          audioService,
          tracks,
          playerState,
        );
        lastCurrentTrack =
          tracks.find((track) => track.id === restoredTrackId) ?? null;
        setupEventListeners();
      })
      .catch((error) => {
        if (!mounted) return;
        console.error("Failed to load initial app data", error);
        trackStore.setTracks([]);
        initializeAudioService();
        setupEventListeners();
      });

    return () => {
      mounted = false;
    };
  });

  // Clean up event source on component destroy
  onDestroy(() => {
    if (eventSource) {
      closeTrackUpdateEvents(eventSource);
    }

    // Clean up AudioService
    if (audioService) {
      audioService.destroy();
      audioServiceStore.set(undefined);
    }

    streamPreloader?.destroy();

    // Remove event listeners - only in browser
    if (browser && document) {
      document.body.removeEventListener("toggle-sheet", handleToggleMenu);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
  });

  // Handle visibility change events
  function handleVisibilityChange() {
    if (document.visibilityState === "hidden") {
      savePlayerState(
        audioService,
        $trackStore.currentTrack,
        $trackStore.is_shuffle,
      );
    }
  }

  $effect(() => {
    updateEffectStats("Layout_PlaybackStateSubscription");
    if (!audioService) return;

    let wasPlaying = false;
    return audioService.isPlayingStore.subscribe((value) => {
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

  // TODO: maybe we should do that inside audio service idk
  $effect(() => {
    updateEffectStats("Layout_TrackChangeHandler");
    if (audioService && $trackStore.currentTrack !== lastCurrentTrack) {
      const shouldAutoPlay =
        isPlaying || $trackStore.playRequestId !== lastPlayRequestId;
      audioService.updateAudioSource($trackStore.currentTrack, shouldAutoPlay);
      if (shouldAutoPlay) {
        savePlayerState(
          audioService,
          $trackStore.currentTrack,
          $trackStore.is_shuffle,
        );
      }
      lastCurrentTrack = $trackStore.currentTrack;
      lastPlayRequestId = $trackStore.playRequestId;
    }
  });

  function updateStreamPreload(canStart: boolean) {
    streamPreloader?.update(
      $trackStore.currentTrack,
      getNextTrackForPreload($trackStore),
      canStart,
    );
  }

  $effect(() => {
    updateEffectStats("Layout_StreamPreloadHandler");
    updateStreamPreload(
      isPlaying && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA,
    );
  });

  $effect(() => {
    updateEffectStats("Layout_PeriodicStateSave");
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

  function handleToggleMenu() {
    sheetOpen = !sheetOpen;
  }

  function handleTouchStart(event: TouchEvent) {
    if (window.innerWidth >= 1000) return;
    startX = event.touches[0].clientX;
    startY = event.touches[0].clientY;
  }

  function handleTouchEnd(event: TouchEvent) {
    if (window.innerWidth >= 1000 || !startX || !startY) return;

    const deltaX = event.changedTouches[0].clientX - startX;
    const deltaY = Math.abs(event.changedTouches[0].clientY - startY);

    const cleanup = () => {
      startX = null;
      startY = null;
    };

    if (Math.abs(deltaX) < SWIPE_THRESHOLD || deltaY > Math.abs(deltaX)) {
      return cleanup();
    }

    // Open sidebar: swipe from right edge to left when closed
    if (
      deltaX < -SWIPE_THRESHOLD &&
      startX > window.innerWidth - EDGE_THRESHOLD &&
      !sheetOpen
    ) {
      sheetOpen = true;
    }

    cleanup();
  }
</script>

<Sheet.Root bind:open={sheetOpen}>
  <!-- Main content area that uses full viewport scrolling -->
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

  <Toaster position="top-right" />
  <DownloadReviewModal />

  <!-- Desktop Sidebar - positioned fixed on the right -->
  <aside
    class="desktop:block fixed top-0 right-0 bottom-[var(--footer-height-desktop)] hidden w-64"
    style="padding-top: var(--safe-area-inset-top); padding-right: var(--safe-area-inset-right);"
  >
    <RightSidebar />
  </aside>

  <!-- Mobile Sidebar Sheet -->
  <Sheet.Content side="right" class="w-64 px-6 py-4">
    <RightSidebar />
  </Sheet.Content>

  <!-- Fixed Player Footer -->
  <PlayerFooter audioService={$audioServiceStore} />

  <audio
    bind:this={audio}
    onplaying={() => updateStreamPreload(!audio.paused)}
    preload="none"
    id="mus-audio-element"
    class="hidden"
  ></audio>
</Sheet.Root>
