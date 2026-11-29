import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import { join } from "path";
import { parseFile } from "music-metadata";

interface MetadataInfo {
  id3Version: string;
  duration: number;
}

async function getMetadataInfo(filePath: string): Promise<MetadataInfo> {
  try {
    const metadata = await parseFile(filePath);
    const format = metadata.format;

    let id3Version = "none";
    if (format.tagTypes?.includes("ID3v2.4")) id3Version = "2.4";
    else if (format.tagTypes?.includes("ID3v2.3")) id3Version = "2.3";
    else if (format.tagTypes?.includes("ID3v2.2")) id3Version = "2.2";

    const duration = format.duration ? Math.round(format.duration) : 0;

    return { id3Version, duration };
  } catch {
    return { id3Version: "error", duration: 0 };
  }
}

async function getFileStats(
  filePath: string,
): Promise<{ mtime: number; exists: boolean }> {
  try {
    const stats = await fs.stat(filePath);
    return { mtime: stats.mtimeMs, exists: true };
  } catch {
    return { mtime: 0, exists: false };
  }
}

test.describe("Authenticated User Flows", () => {
  test("playback controls work correctly", async ({ page }) => {
    const musicDir = process.env.E2E_MUSIC_DIR;
    if (!musicDir) {
      throw new Error(
        "Use ./run-tests.sh to provide a disposable music directory",
      );
    }

    const hlsModuleRequests: string[] = [];
    const opusPreloadRequests: string[] = [];
    page.context().on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (pathname.includes("/chunks/hls-playback.")) {
        hlsModuleRequests.push(request.url());
      }
      if (
        pathname.endsWith(".opus") &&
        request.headers()["range"] === "bytes=0-98303"
      ) {
        opusPreloadRequests.push(request.url());
      }
    });
    let savedTrackId = "";
    await expect
      .poll(async () => {
        const response = await page.request.get("/api/v1/tracks");
        if (!response.ok()) return "";
        const tracks = (await response.json()) as {
          id: string;
          artist: string;
        }[];
        savedTrackId =
          tracks.find((track) => track.artist === "The Midnight Echoes")?.id ??
          "";
        return savedTrackId;
      })
      .toMatch(/^[0-9a-f]{64}$/);
    const saved = await page.request.post("/api/v1/player/state", {
      data: {
        current_track_id: savedTrackId,
        progress_seconds: 1,
        volume_level: 1,
        is_muted: false,
        is_playing: true,
        is_shuffle: false,
        is_repeat: true,
      },
    });
    expect(saved.ok()).toBe(true);
    await page.addInitScript({
      content: `
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () {
          this.dataset.playCalls = String(Number(this.dataset.playCalls ?? 0) + 1);
          return play.call(this);
        };
      `,
    });
    await page.goto("/");
    await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute(
      "content",
      "only dark",
    );
    await expect(page.locator('meta[name="darkreader-lock"]')).toHaveCount(1);

    const midnightEchoesTrack = page
      .locator('[data-testid="track-item"]')
      .filter({ hasText: "The Midnight Echoes" });
    const lunaTrack = page
      .locator('[data-testid="track-item"]')
      .filter({ hasText: "Luna Solaris" });

    await expect(midnightEchoesTrack).toBeVisible({ timeout: 5000 });
    await expect(lunaTrack).toBeVisible();
    await expect(page.locator(".fixed.bottom-0")).toContainText(
      "The Midnight Echoes - Digital Dreams",
    );
    await expect(midnightEchoesTrack).toHaveClass(/bg-secondary/);
    await expect(page.locator("audio")).toHaveJSProperty("paused", true);
    await expect(page.locator("audio")).not.toHaveAttribute(
      "data-play-calls",
      /.+/,
    );
    await expect(
      midnightEchoesTrack
        .getByTestId("track-progress-slider")
        .getByRole("slider"),
    ).toHaveAttribute("aria-valuenow", "1");
    await expect
      .poll(() =>
        page.evaluate(() => navigator.serviceWorker.controller !== null),
      )
      .toBe(true);
    expect(hlsModuleRequests).toHaveLength(0);

    await lunaTrack.click();

    await expect(page.locator(".fixed.bottom-0")).toContainText(
      "Luna Solaris - Cosmic Wanderer",
    );
    await expect(page.locator("audio")).toHaveJSProperty("paused", false);
    // play() can set paused=false before a lazy HLS stream has delivered audio.
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector("audio")!.currentTime),
      )
      .toBeGreaterThan(0);
    await expect(page.locator("audio")).toHaveAttribute(
      "src",
      /\/opus-96k-v1\.opus$/,
    );
    await expect.poll(() => opusPreloadRequests.length).toBeGreaterThan(0);
    expect(hlsModuleRequests).toHaveLength(0);
    await expect(lunaTrack).toHaveClass(/bg-secondary/);
    await expect(midnightEchoesTrack).not.toHaveClass(/bg-secondary/);

    const sourceFile = join(
      musicDir,
      "The Midnight Echoes - Digital Dreams.wav",
    );
    const originalFile = join(
      process.cwd(),
      "original",
      "The Midnight Echoes - Digital Dreams.wav",
    );

    const preMetadata = await getMetadataInfo(originalFile);
    const preStats = await getFileStats(originalFile);
    expect(preMetadata.id3Version).toBe("2.4");

    await fs.unlink(sourceFile);
    await expect(midnightEchoesTrack).not.toBeVisible({ timeout: 10000 });
    await fs.copyFile(originalFile, sourceFile);

    await expect(midnightEchoesTrack).toBeVisible({ timeout: 10000 });
    await expect
      .poll(async () => (await getMetadataInfo(sourceFile)).id3Version)
      .toBe("2.3");
    const postMetadata = await getMetadataInfo(sourceFile);
    const postStats = await getFileStats(sourceFile);

    // File has to become ID3v2.3 after processing - before start of tests it was v2.4
    expect(postMetadata.id3Version).toBe("2.3");
    expect(postStats.mtime).not.toBe(preStats.mtime);
    expect(postMetadata.duration).toBeGreaterThan(0);

    const trackId = (await midnightEchoesTrack.getAttribute("id"))?.replace(
      "track-item-",
      "",
    );
    expect(trackId).toMatch(/^[0-9a-f]{64}$/);
    for (const size of ["small", "original"]) {
      const cover = await page.request.get(
        `/api/v1/tracks/${trackId}/covers/${size}.webp`,
      );
      await expect(cover).toBeOK();
      expect(cover.headers()["content-type"]).toBe("image/webp");
    }

    await expect(page.locator(".fixed.bottom-0")).toContainText(
      "Luna Solaris - Cosmic Wanderer",
    );
    await expect(page.locator("audio")).toHaveJSProperty("paused", false);

    const unavailableOpus = `**/tracks/${trackId}/*.opus`;
    const missingInit = `**/tracks/${trackId}/hls/v2/*/*-init.mp4`;
    let playlistRequests = 0;
    page.on("request", (request) => {
      if (
        new URL(request.url()).pathname ===
        `/api/v1/tracks/${trackId}/hls/v2/index.m3u8`
      ) {
        playlistRequests++;
      }
    });
    await page.route(unavailableOpus, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 503 })
        : route.continue(),
    );
    await page.route(missingInit, (route) => route.fulfill({ status: 404 }), {
      times: 1,
    });
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(".opus") && response.status() === 503,
      ),
      page.waitForResponse(
        (response) =>
          response.url().endsWith("-init.mp4") && response.status() === 404,
      ),
      page.getByRole("button", { name: "Next Track" }).click(),
    ]);

    await expect(page.locator(".fixed.bottom-0")).toContainText(
      "The Midnight Echoes - Digital Dreams",
    );
    const audio = page.locator("audio");
    await expect(audio).toHaveAttribute(
      "src",
      /^blob:|\/hls\/v2\/index\.m3u8$/,
    );
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector("audio")!.currentTime),
      )
      .toBeGreaterThan(0);
    await page.unroute(unavailableOpus);
    if ((await audio.getAttribute("src"))?.startsWith("blob:")) {
      expect(hlsModuleRequests).toHaveLength(1);
      expect(playlistRequests).toBe(2);
    } else {
      expect(hlsModuleRequests).toHaveLength(0);
    }
    await expect(midnightEchoesTrack).toHaveClass(/bg-secondary/);
    await expect(lunaTrack).not.toHaveClass(/bg-secondary/);

    const beforeCutDuration =
      (await parseFile(sourceFile)).format.duration ?? 0;
    const beforeCutBytes = await fs.readFile(sourceFile);
    await midnightEchoesTrack
      .locator('button[aria-label="Edit track"]')
      .click();
    await page.getByRole("button", { name: "Select section" }).click();
    const cutStart = page.getByLabel("Remove from");
    await expect(cutStart).toBeVisible();
    await cutStart.fill("0:00.250");
    await page.getByLabel("To", { exact: true }).fill("0:00.750");
    await expect(
      page.getByRole("region", { name: "Removed section" }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Preview join" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Cut start plus 1 second" }).click();
    await expect(cutStart).toHaveValue("0:01.250");
    await page
      .getByRole("button", { name: "Cut start minus 1 second" })
      .click();
    await expect(cutStart).toHaveValue("0:00.250");
    const saveCut = page.getByRole("button", { name: "Save & cut" });
    await expect(saveCut).toBeDisabled();

    await page.getByRole("button", { name: "Preview join" }).click();
    const preview = page.getByLabel("Cut join preview");
    await expect(preview).toBeVisible();
    await expect(preview).toHaveJSProperty("readyState", 4);
    expect(await fs.readFile(sourceFile)).toEqual(beforeCutBytes);
    await expect(page.locator("audio").first()).toHaveJSProperty(
      "paused",
      true,
    );
    await page.getByRole("button", { name: "Hear removed section" }).click();
    const removedPreview = page.getByLabel("Selected section preview");
    await expect(removedPreview).toHaveJSProperty("readyState", 4);
    await expect(preview).toBeVisible();
    await expect(preview).toHaveJSProperty("paused", true);
    await expect(page.locator('label[for="confirm-cut"]')).toHaveCSS(
      "cursor",
      "pointer",
    );

    await page
      .getByRole("checkbox", { name: "Apply this cut when saving" })
      .check();
    await expect(saveCut).toBeEnabled();
    const startHandle = page.getByRole("slider", {
      name: "Cut start",
      exact: true,
    });
    await startHandle.focus();
    await startHandle.press("ArrowRight");
    await expect(saveCut).toBeDisabled();
    await expect(preview).not.toBeVisible();
    await cutStart.fill("0:00.250");
    await page
      .getByRole("checkbox", { name: "Apply this cut when saving" })
      .check();
    await saveCut.click();
    await expect(
      page.getByRole("button", { name: "Select section" }),
    ).not.toBeVisible();
    await expect
      .poll(async () => (await parseFile(sourceFile)).format.duration ?? 0)
      .toBeCloseTo(beforeCutDuration - 0.5, 2);
    await expect(midnightEchoesTrack).toBeVisible();
    await expect(midnightEchoesTrack).not.toHaveAttribute(
      "id",
      `track-item-${trackId}`,
    );
    await midnightEchoesTrack.click();
    await expect(page.locator("audio").first()).toHaveJSProperty(
      "paused",
      false,
    );

    await midnightEchoesTrack
      .locator('button[aria-label="Edit track"]')
      .click();
    await page.getByRole("checkbox", { name: "Cover", exact: true }).check();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const categories = async () => {
      const response = await page.request.get("/api/v1/tracks");
      const tracks = (await response.json()) as {
        artist: string;
        tags: { name: string }[];
      }[];
      return (
        tracks
          .find((track) => track.artist === "The Midnight Echoes")
          ?.tags.map((tag) => tag.name) ?? []
      );
    };
    await expect.poll(categories).toEqual(["cover"]);
    await page.reload();
    await expect(midnightEchoesTrack).toBeVisible();
    await midnightEchoesTrack
      .locator('button[aria-label="Edit track"]')
      .click();
    const cover = page.getByRole("checkbox", { name: "Cover", exact: true });
    await expect(cover).toBeChecked();
    await cover.uncheck();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(categories).toEqual([]);
  });
});
