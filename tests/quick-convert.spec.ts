import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

const loopVideo = `data:video/mp4;base64,${readFileSync(new URL('./fixtures/preview-loop.mp4', import.meta.url)).toString('base64')}`;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(({ loopVideo }) => {
    const testWindow = window as typeof window & { __TAURI_INTERNALS__: unknown; testRequests: Record<string, unknown>[] };
    testWindow.testRequests = [];
    const preview = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect fill="#29465f" width="640" height="360"/><circle cx="320" cy="180" r="90" fill="#93c5fd"/><path d="M0 300L250 120L480 360H0" fill="#101a2b"/></svg>')}`;
    const callbacks = new Map<number, (data: unknown) => void>();
    let callbackIndex = 0;
    const listeners = new Map<string, number>();
    let savedPreview: Record<string, unknown> = {};
    testWindow.__TAURI_INTERNALS__ = {
      transformCallback: (callback: (data: unknown) => void) => { callbacks.set(++callbackIndex, callback); return callbackIndex; },
      unregisterCallback: (id: number) => { callbacks.delete(id); },
      invoke: async (command: string, args: Record<string, unknown> = {}) => {
        testWindow.testRequests.push({ command, ...args });
        if (command === "get_launch_file") return "K:\\Clips\\Test clip [01].mp4";
        if (command === "probe_media") return {
          file_path: "K:\\Clips\\Test clip [01].mp4", format_name: "mov,mp4", duration_seconds: 120,
          size_bytes: 104857600, bitrate: 6990506, has_hdr10: false, has_dolby_vision: false,
          video_streams: [{ index: 0, codec_name: "h264", profile: "High", width: 1920, height: 1080, fps: 60,
            pix_fmt: "yuv420p", has_hdr10: false, has_dolby_vision: false }],
          audio_streams: [{ index: 1, codec_name: "aac", channels: 2, language: "eng", bitrate: 128000 }],
          subtitle_streams: [{ index: 2, codec_name: "subrip", language: "eng", title: "English" },
            { index: 3, codec_name: "subrip", language: "spa", title: "Spanish" }],
          suggested_output: "K:\\Clips\\Test clip [01].encoded.mkv"
        };
        if (command === "preview_frame") return preview;
        if (command === "cancel_preview" || command === "window_control" || command === "preview_on_top" || command === "preview_window") return null;
        if (command === "plugin:event|listen") { listeners.set(args.event as string, args.handler as number); return callbackIndex; }
        if (command === "plugin:event|unlisten") return null;
        if (command === "publish_preview_state") { savedPreview = { ...savedPreview, ...args.payload as object }; return null; }
        if (command === "get_preview_state") return { ...savedPreview };
        if (command === "preview_action") { const id = listeners.get("preview-action"); if (id) callbacks.get(id)?.({ event: "preview-action", id, payload: args.action }); return null; }
        if (command === "render_preview") {
          const request = args.request as { encode: { cq: number; quality_mode: string; resolution_percent: number; crop: { width: number; height: number } | null }; seconds: number; looping: boolean };
          return { image: `${preview}#${request.encode.cq}-${request.encode.quality_mode}-${request.encode.resolution_percent}-${request.encode.crop?.width ?? 1920}`, video: request.looping ? loopVideo : null,
            seconds: request.seconds, duration: request.looping ? 3 : 0.5,
            width: Math.round((request.encode.crop?.width ?? 1920) * request.encode.resolution_percent / 100 / 2) * 2,
            height: Math.round((request.encode.crop?.height ?? 1080) * request.encode.resolution_percent / 100 / 2) * 2,
            pipeline: "NVDEC + CUDA filters + HEVC NVENC" };
        }
        if (command === "get_encode_status") return { running: false, message: "Completed", progress: 100, fps: 90, speed: 3, eta_seconds: null };
        if (command === "run_encode") return { command_line: "ffmpeg test", stdout: "", stderr: "test diagnostic",
          success: true, canceled: false, pipeline: "NVDEC + CUDA filters + HEVC NVENC",
          output_path: "K:\\Clips\\Test clip [01].encoded.mkv", output_size_bytes: 40000000 };
        throw Error(`Unexpected command: ${command}`);
      }
    };
  }, { loopVideo });
  await page.goto("/");
});

test("size estimates follow sliders and trim, and selected times reach the encoder", async ({ page }) => {
  await expect(page.getByRole("heading", { name: "Test clip [01].mp4", exact: true })).toBeVisible();
  await expect(page.getByText("~70.00 MiB", { exact: true })).toBeVisible();
  const saved = page.getByRole("meter", { name: "Estimated space saved" });
  await expect(saved).toHaveAttribute("aria-valuenow", "30");
  await page.getByRole("button", { name: /Trim start and end/ }).click();
  await expect(page.getByAltText(/First frame at/)).toBeVisible();
  await page.getByLabel("Start (seconds)").fill("30");
  await page.getByLabel("End (seconds)").fill("90");
  await expect(page.getByText("~35.00 MiB", { exact: true })).toBeVisible();
  await expect(saved).toHaveAttribute("aria-valuenow", "65");
  await expect(page.getByRole("slider", { name: "Trim start", exact: true })).toHaveAttribute("aria-valuenow", "30");
  await page.getByRole("slider", { name: "Trim start", exact: true }).focus();
  await page.keyboard.press("Shift+ArrowRight");
  await expect(page.getByLabel("Start (seconds)")).toHaveValue("31");
  await expect(page.getByAltText(/First frame at 0:00:31/)).toBeVisible();
  await page.getByRole("slider", { name: "Resolution percent" }).fill("50");
  await expect(page.getByText("960 x 540", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Reencode video", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Video ready" })).toBeVisible();
  await expect(page.getByRole("meter", { name: "Actual space saved" })).toHaveAttribute("aria-valuenow", "61.9");
  const requests = await page.evaluate(() => (window as unknown as { testRequests: Record<string, unknown>[] }).testRequests);
  const request = requests.find(r => r.command === "run_encode")?.request;
  expect(request).toMatchObject({ start_seconds: 31, end_seconds: 90, resolution_percent: 50,
    target_percent: 70, include_subtitles: false, selected_audio_indexes: [1], acceleration: "auto" });
});

test("dragging handles updates live previews, keeps a valid range, and fits a narrow window", async ({ page }) => {
  await page.getByRole("button", { name: /Trim start and end/ }).click();
  const handle = page.getByRole("slider", { name: "Trim start", exact: true });
  await expect(page.getByAltText(/First frame at/)).toBeVisible();
  await handle.scrollIntoViewIfNeeded();
  const bounds = await handle.boundingBox();
  const strip = await page.locator(".filmstrip").boundingBox();
  if (!bounds || !strip) throw Error("Missing trim handle geometry");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(strip.x + strip.width * 0.25, bounds.y + bounds.height / 2, { steps: 8 });
  await page.mouse.up();
  const value = Number(await handle.getAttribute("aria-valuenow"));
  expect(value).toBeGreaterThan(29); expect(value).toBeLessThan(31);
  await expect(page.getByAltText(/First frame at 0:00:(29|30)/)).toBeVisible();
  await page.screenshot({ path: ".local-tests/quick-convert-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 620, height: 880 });
  await expect(page.getByLabel("Save as", { exact: true })).toHaveValue(/encoded.mkv$/);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
  const outputBounds = await page.getByLabel("Save as", { exact: true }).boundingBox();
  expect(outputBounds!.width).toBeGreaterThan(400);
  await page.screenshot({ path: ".local-tests/quick-convert-narrow.png", fullPage: true });
});

test("CQ gives no invented size estimate and subtitles only list English tracks", async ({ page }) => {
  await page.getByRole("button", { name: "Quality (CQ)" }).click();
  await expect(page.getByText("Depends on content", { exact: true })).toBeVisible();
  await expect(page.getByRole("meter")).toHaveCount(0);
  await page.getByText("Tracks, speed & source details", { exact: true }).click();
  await page.getByRole("checkbox", { name: /Include selected English subtitles/ }).check();
  await expect(page.getByText("#2 subrip English", { exact: true })).toBeVisible();
  await expect(page.getByText("Spanish", { exact: true })).toHaveCount(0);
});

test("spectrum savings respect presets and do not claim savings on a larger encode", async ({ page }) => {
  await page.getByLabel("Encoding preset", { exact: true }).selectOption("compact");
  await expect(page.getByRole("meter", { name: "Estimated space saved" })).toHaveAttribute("aria-valuenow", "50");
  await page.getByLabel("Encoding preset", { exact: true }).selectOption("detail");
  await expect(page.getByRole("meter")).toHaveCount(0);
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = async (command: string, args: unknown) => {
      const result = await invoke(command, args);
      return command === "run_encode" ? { ...result, output_size_bytes: 131072000 } : result;
    };
  });
  await page.getByRole("button", { name: "Reencode video", exact: true }).click();
  await expect(page.getByText("25.0% larger")).toBeVisible();
  await expect(page.getByRole("meter")).toHaveCount(0);
});

test("the live monitor follows measured progress and keeps cancel available at any scroll position", async ({ page }) => {
  await page.setViewportSize({ width: 1520, height: 980 });
  await expect(page.getByAltText(/Current encoded preview/)).toBeVisible();
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    let finish: () => void;
    let polls = 0;
    api.invoke = async (command: string, args: unknown) => {
      if (command === "get_encode_status") return ++polls === 1
        ? { running: false, message: "Completed", progress: 100, fps: 90, speed: 3, eta_seconds: null }
        : { running: true, message: "NVDEC + CUDA filters + HEVC NVENC", progress: 42.5, fps: 48.2, speed: 1.93, eta_seconds: 36 };
      if (command === "run_encode") {
        await new Promise<void>(resolve => { finish = resolve; });
        return { success: false, canceled: true, pipeline: "NVENC", stderr: "Canceled by user." };
      }
      if (command === "cancel_encode") { finish(); return true; }
      return invoke(command, args);
    };
  });
  await page.getByRole("button", { name: "Reencode video", exact: true }).click();
  const monitor = page.getByRole("region", { name: "Encode progress" });
  const progress = monitor.getByRole("progressbar", { name: "Encoding progress" });
  await expect(progress).toHaveAttribute("aria-valuenow", "42.5");
  await expect(monitor).toContainText("0:00:36");
  await expect(monitor).toContainText("48.2 fps / 1.93x");
  await page.locator(".app-workspace").evaluate(el => { el.scrollTop = 0; });
  await expect(monitor).toBeInViewport({ ratio: 1 });
  const bar = await progress.boundingBox();
  expect(bar!.width).toBeGreaterThan(1420);
  expect((await progress.locator(".spectrum-fill").boundingBox())!.width / bar!.width).toBeCloseTo(0.425, 2);
  await page.screenshot({ path: ".local-tests/spectrum-encode.png" });
  await page.setViewportSize({ width: 620, height: 600 });
  await expect(monitor).toBeInViewport({ ratio: 1 });
  await expect(monitor.getByRole("button", { name: "Cancel encode" })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: ".local-tests/spectrum-compact.png" });
  await monitor.getByRole("button", { name: "Cancel encode" }).click();
  await expect(page.getByRole("heading", { name: "Canceled" })).toBeVisible();
  await expect(progress).toHaveCount(0);
});

test("preview wheels stop on success or error and respect reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.getByAltText(/Current encoded preview/)).toBeVisible();
  await page.getByRole("button", { name: "Refresh preview" }).click();
  const wheel = page.locator(".preview-updating .busy-wheel");
  await expect(wheel).toBeVisible();
  await expect(wheel).toHaveCSS("animation-name", "none");
  await expect(wheel).toHaveCount(0);
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = async (command: string, args: unknown) => {
      if (command === "render_preview") throw Error("Failed to load frame");
      return invoke(command, args);
    };
  });
  await page.getByRole("button", { name: "Refresh preview" }).click();
  await expect(page.getByRole("alert")).toContainText("Failed to load frame");
  await expect(wheel).toHaveCount(0);
});

test("processed preview refreshes and comparison pins the previous settings", async ({ page }) => {
  await page.setViewportSize({ width: 1520, height: 980 });
  const current = page.getByAltText(/Current encoded preview/);
  await expect(current).toBeVisible();
  const original = await current.getAttribute("src");
  await page.getByRole("button", { name: "Compare / pin preview" }).click();
  const reference = page.getByAltText(/Reference encoded preview/);
  await expect(reference).toHaveAttribute("src", original!);
  await page.getByRole("button", { name: "Quality (CQ)", exact: true }).click();
  await page.getByRole("slider", { name: "Constant quality" }).fill("24");
  await expect(current).not.toHaveAttribute("src", original!);
  await expect(reference).toHaveAttribute("src", original!);
  await page.getByRole("button", { name: "Superimpose", exact: true }).click();
  await page.getByRole("slider", { name: "Comparison reveal" }).fill("25");
  await expect(page.locator(".wipe-current")).toHaveCSS("clip-path", "inset(0px 75% 0px 0px)");
  await expect(page.getByRole("slider", { name: "Comparison wipe" })).toHaveAttribute("aria-valuenow", "25");
  await page.screenshot({ path: ".local-tests/preview-comparison.png", fullPage: true });
  const aside = await page.getByRole("complementary", { name: "Video preview panel" }).boundingBox();
  const controls = await page.locator(".editor-controls").boundingBox();
  expect(aside!.x).toBeGreaterThan(controls!.x + controls!.width);
});

test("loop position, presets and pop-out use the current preview state", async ({ page }) => {
  await page.getByLabel("Encoding preset", { exact: true }).selectOption("recording");
  await expect(page.getByRole("heading", { name: "Make it fit", exact: true })).toHaveCount(0);
  await page.getByLabel("Loop 3 seconds", { exact: true }).check();
  await page.getByRole("spinbutton", { name: "Preview at seconds" }).fill("32");
  const video = page.getByLabel("Current video preview", { exact: true });
  await expect(video).toBeVisible();
  await expect(video).toHaveJSProperty("loop", true);
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Pause preview", exact: true }).click();
  await expect(video).toHaveJSProperty("paused", true);
  await page.getByRole("button", { name: "Pop out video", exact: true }).click();
  await expect(page.getByRole("button", { name: "Dock video", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Dock video", exact: true }).click();
  await page.getByRole("button", { name: "Customize preset", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Make it fit", exact: true })).toBeVisible();
  await expect(page.getByRole("slider", { name: "Constant quality" })).toHaveValue("20");
  await expect(page.getByRole("slider", { name: "Resolution percent" })).toHaveValue("75");
  const requests = await page.evaluate(() => (window as unknown as { testRequests: Record<string, unknown>[] }).testRequests);
  expect(requests.some(r => r.command === "render_preview" && (r.request as { seconds: number }).seconds === 32)).toBe(true);
  expect(requests.filter(r => r.command === "preview_window")).toEqual(expect.arrayContaining([
    expect.objectContaining({ open: true }), expect.objectContaining({ open: false })]));
});

test("crop geometry is adjustable and reaches both preview and final encoder", async ({ page }) => {
  await page.getByRole("button", { name: "Crop video", exact: true }).click();
  await expect(page.getByAltText("Uncropped source for crop selection")).toBeVisible();
  await page.getByLabel("Crop width", { exact: true }).fill("960");
  await page.getByLabel("Crop height", { exact: true }).fill("540");
  await page.getByLabel("Crop x", { exact: true }).fill("100");
  await page.getByLabel("Crop y", { exact: true }).fill("50");
  await page.getByRole("button", { name: "Move crop area" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByLabel("Crop x", { exact: true })).toHaveValue("102");
  await expect(page.getByAltText(/Current encoded preview/)).toBeVisible();
  await page.getByRole("button", { name: "Reencode video", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Video ready" })).toBeVisible();
  const requests = await page.evaluate(() => (window as unknown as { testRequests: Record<string, unknown>[] }).testRequests);
  expect(requests.find(r => r.command === "run_encode")?.request).toMatchObject({ crop: { x: 102, y: 50, width: 960, height: 540 } });
  await page.getByLabel("Crop aspect ratio", { exact: true }).selectOption("1:1");
  await expect(page.getByLabel("Crop width", { exact: true })).toHaveValue("540");
  await expect(page.getByLabel("Crop height", { exact: true })).toHaveValue("540");
  await page.locator(".crop-editor").scrollIntoViewIfNeeded();
  await page.screenshot({ path: ".local-tests/crop-editor.png", fullPage: true });
});

test("lifting a held trim handle slows scrubbing without changing the cut on vertical motion", async ({ page }) => {
  await page.getByRole("button", { name: /Trim start and end/ }).click();
  await page.getByLabel("Start (seconds)").fill("20");
  const handle = page.getByRole("slider", { name: "Trim start", exact: true });
  await handle.scrollIntoViewIfNeeded();
  const rect = await handle.boundingBox();
  if (!rect) throw Error("Missing handle");
  const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + 100, y, { steps: 8 });
  const coarse = Number(await handle.getAttribute("aria-valuenow"));
  await page.mouse.move(x + 100, y - 120, { steps: 8 });
  const afterLift = Number(await handle.getAttribute("aria-valuenow"));
  expect(Math.abs(afterLift - coarse)).toBeLessThan(1 / 60);
  await page.mouse.move(x + 200, y - 120, { steps: 8 });
  const fine = Number(await handle.getAttribute("aria-valuenow"));
  expect(coarse - 20).toBeGreaterThan(1);
  expect(fine - coarse).toBeGreaterThan(0);
  expect(fine - coarse).toBeLessThan((coarse - 20) * 0.15);
  await expect(page.getByText(/Fine scrubbing \/ 10% speed/)).toBeVisible();
  expect(Math.abs(fine * 60 - Math.round(fine * 60))).toBeLessThan(0.001);
  await page.mouse.up();
});

test("integrated title bar keeps standard window controls", async ({ page }) => {
  await page.getByRole("button", { name: "Minimize window", exact: true }).click();
  await page.getByRole("button", { name: "Maximize or restore window", exact: true }).click();
  const requests = await page.evaluate(() => (window as unknown as { testRequests: Record<string, unknown>[] }).testRequests);
  expect(requests.filter(r => r.command === "window_control")).toEqual([
    { command: "window_control", action: "minimize" }, { command: "window_control", action: "maximize" }
  ]);
  await expect(page.locator("[data-tauri-drag-region]").first()).toBeVisible();
});

test("crop view zooms in after release and pulls back while expanding the selection", async ({ page }) => {
  await page.setViewportSize({ width: 1520, height: 980 });
  await page.getByRole("button", { name: "Crop video", exact: true }).click();
  await expect(page.getByAltText("Uncropped source for crop selection")).toBeVisible();
  const stage = page.locator(".crop-stage");
  const handle = page.getByRole("button", { name: "Resize crop top left", exact: true });
  await handle.scrollIntoViewIfNeeded();
  const bounds = await handle.boundingBox();
  const viewport = await stage.boundingBox();
  if (!bounds || !viewport) throw Error("Missing crop geometry");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(viewport.x + viewport.width * 0.35, viewport.y + viewport.height * 0.35, { steps: 12 });
  await expect(stage).toHaveAttribute("data-view-width", "1920");
  const cutWidth = Number(await page.getByLabel("Crop width", { exact: true }).inputValue());
  const cutHeight = Number(await page.getByLabel("Crop height", { exact: true }).inputValue());
  await page.mouse.up();
  const target = Math.min(1920, Math.max(240, cutWidth * 1.28));
  await expect.poll(async () => Math.abs(Number(await stage.getAttribute("data-view-width")) - target)).toBeLessThan(0.1);
  await expect(page.getByLabel("Crop width", { exact: true })).toHaveValue(String(cutWidth));
  await expect(page.getByLabel("Crop height", { exact: true })).toHaveValue(String(cutHeight));
  await page.locator(".crop-editor").scrollIntoViewIfNeeded();
  await page.screenshot({ path: ".local-tests/crop-auto-zoom.png" });
  await handle.scrollIntoViewIfNeeded();
  const zoomedHandle = await handle.boundingBox(), zoomedViewport = await stage.boundingBox();
  if (!zoomedHandle || !zoomedViewport) throw Error("Missing zoomed crop geometry");
  const x = zoomedHandle.x + zoomedHandle.width / 2, y = zoomedHandle.y + zoomedHandle.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x - zoomedViewport.width * 0.4, y - zoomedViewport.height * 0.4, { steps: 16 });
  expect(Number(await stage.getAttribute("data-view-width"))).toBeGreaterThan(target * 1.1);
  expect(Number(await page.getByLabel("Crop width", { exact: true }).inputValue())).toBeGreaterThan(cutWidth);
  await page.mouse.up();
  const requests = await page.evaluate(() => (window as unknown as { testRequests: Record<string, unknown>[] }).testRequests);
  expect(requests.some(r => r.command === "preview_frame" && r.maxWidth === 2560)).toBe(true);
});

test("zoomed crop movement uses source pixels and full-frame view preserves the crop", async ({ page }) => {
  await page.setViewportSize({ width: 1520, height: 980 });
  await page.getByRole("button", { name: "Crop video", exact: true }).click();
  await expect(page.getByAltText("Uncropped source for crop selection")).toBeVisible();
  await page.getByLabel("Crop width", { exact: true }).fill("480");
  await page.getByLabel("Crop height", { exact: true }).fill("270");
  await page.getByLabel("Crop x", { exact: true }).fill("700");
  await page.getByLabel("Crop y", { exact: true }).fill("400");
  const stage = page.locator(".crop-stage");
  await expect.poll(async () => Math.abs(Number(await stage.getAttribute("data-view-width")) - 614.4)).toBeLessThan(0.1);
  const move = page.getByRole("button", { name: "Move crop area", exact: true });
  await move.scrollIntoViewIfNeeded();
  const selected = await move.boundingBox(), viewport = await stage.boundingBox();
  if (!selected || !viewport) throw Error("Missing crop viewport");
  const x = selected.x + selected.width / 2, y = selected.y + selected.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + 30, y + 20);
  const actualX = Number(await page.getByLabel("Crop x", { exact: true }).inputValue());
  const actualY = Number(await page.getByLabel("Crop y", { exact: true }).inputValue());
  expect(Math.abs(actualX - (700 + 30 / viewport.width * 614.4))).toBeLessThanOrEqual(2);
  expect(Math.abs(actualY - (400 + 20 / viewport.height * 345.6))).toBeLessThanOrEqual(2);
  await page.mouse.up();
  await page.getByRole("button", { name: "Show full frame", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Auto zoom", exact: true })).not.toBeChecked();
  await expect.poll(async () => Number(await stage.getAttribute("data-view-width"))).toBe(1920);
  await expect(page.getByLabel("Crop width", { exact: true })).toHaveValue("480");
  await expect(page.getByLabel("Crop x", { exact: true })).toHaveValue(String(actualX));
  await page.getByRole("button", { name: "Reset crop", exact: true }).click();
  await expect(page.getByLabel("Crop width", { exact: true })).toHaveValue("1920");
  await expect(page.getByLabel("Crop height", { exact: true })).toHaveValue("1080");
});
