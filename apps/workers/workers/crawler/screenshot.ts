import type { CDPSession, Page } from "patchright";
import sharp from "sharp";

const DEFAULT_ONESHOT_MAX_PX = 30_000;
const DEFAULT_SLICE_HEIGHT_PX = 8_000;
const DEFAULT_MAX_TOTAL_HEIGHT_PX = 65_000;
const DEFAULT_MAX_WIDTH_PX = 16_384;
const DEFAULT_JPEG_QUALITY = 80;

export interface ScreenshotOptions {
  fullPage: boolean;
  oneshotMaxPx?: number;
  sliceHeightPx?: number;
  maxTotalHeightPx?: number;
  maxWidthPx?: number;
}

export interface ScreenshotLogger {
  warn: (message: string) => void;
}

interface LayoutMetricsResult {
  cssContentSize?: { width?: number; height?: number };
  contentSize?: { width?: number; height?: number };
}

interface CaptureScreenshotResult {
  data: string;
}

interface ResolvedOptions {
  oneshotMaxPx: number;
  sliceHeightPx: number;
  maxTotalHeightPx: number;
  maxWidthPx: number;
}

function assertPositiveFinite(name: string, value: number): number {
  const floored = Math.floor(value);
  if (!Number.isFinite(value) || floored < 1) {
    throw new RangeError(`${name} must be a finite number >= 1, got ${value}`);
  }
  return floored;
}

function resolveOptions(options: ScreenshotOptions): ResolvedOptions {
  return {
    oneshotMaxPx: assertPositiveFinite(
      "oneshotMaxPx",
      options.oneshotMaxPx ?? DEFAULT_ONESHOT_MAX_PX,
    ),
    sliceHeightPx: assertPositiveFinite(
      "sliceHeightPx",
      options.sliceHeightPx ?? DEFAULT_SLICE_HEIGHT_PX,
    ),
    maxTotalHeightPx: assertPositiveFinite(
      "maxTotalHeightPx",
      options.maxTotalHeightPx ?? DEFAULT_MAX_TOTAL_HEIGHT_PX,
    ),
    maxWidthPx: assertPositiveFinite(
      "maxWidthPx",
      options.maxWidthPx ?? DEFAULT_MAX_WIDTH_PX,
    ),
  };
}

function viewportOrStandardCapture(
  page: Page,
  fullPage: boolean,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  return page.screenshot({
    // If you change this, change the content type in CAPTURED_ASSETS too.
    type: "jpeg",
    fullPage,
    quality: DEFAULT_JPEG_QUALITY,
  });
}

function sendCdpWithAbort<T>(
  cdp: CDPSession,
  signal: AbortSignal,
  method: string,
  params?: Record<string, unknown>,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    cdp.send(method as never, params as never).then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res as T);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(signal.aborted ? signal.reason : err);
      },
    );
  });
}

async function withCDPSession<T>(
  page: Page,
  signal: AbortSignal,
  fn: (cdp: CDPSession) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  // If newCDPSession rejects mid-handshake, no session handle is returned to detach.
  const cdp = await page.context().newCDPSession(page);
  let detached = false;
  const detachOnce = () => {
    if (detached) return Promise.resolve();
    detached = true;
    return cdp.detach().catch(() => {
      // Ignore errors — the session or page may already be closed.
    });
  };
  const onAbort = () => {
    void detachOnce();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    return await fn(cdp);
  } finally {
    signal.removeEventListener("abort", onAbort);
    await detachOnce();
  }
}

function resolveContentDimensions(metrics: LayoutMetricsResult): {
  width: number;
  height: number;
} {
  for (const candidate of [metrics.cssContentSize, metrics.contentSize]) {
    const w = candidate?.width;
    const h = candidate?.height;
    if (
      typeof w === "number" &&
      Number.isFinite(w) &&
      w > 0 &&
      typeof h === "number" &&
      Number.isFinite(h) &&
      h > 0
    ) {
      return { width: Math.ceil(w), height: Math.ceil(h) };
    }
  }
  return { width: 0, height: 0 };
}

async function captureClippedPngSlice(
  cdp: CDPSession,
  signal: AbortSignal,
  y: number,
  width: number,
  height: number,
): Promise<Buffer> {
  const { data } = await sendCdpWithAbort<CaptureScreenshotResult>(
    cdp,
    signal,
    "Page.captureScreenshot",
    {
      format: "png",
      captureBeyondViewport: true,
      fromSurface: true,
      clip: { x: 0, y, width, height, scale: 1 },
    },
  );
  return Buffer.from(data, "base64");
}

async function fitSliceToBounds(
  buf: Buffer,
  expectedWidth: number,
  expectedHeight: number,
  maxHeight: number,
): Promise<Buffer> {
  const meta = await sharp(buf).metadata();
  const w = meta.width ?? expectedWidth;
  const h = meta.height ?? expectedHeight;
  if (w <= expectedWidth && h <= maxHeight) {
    return buf;
  }
  // Karakeep's crawler viewport runs at DPR 1 (1440x900); if a caller overrides DPR > 1,
  // downscale device pixels to the CSS clip box so slices stitch without losing coverage.
  if (w > expectedWidth && h > expectedHeight) {
    return sharp(buf)
      .resize(expectedWidth, Math.min(expectedHeight, maxHeight), {
        fit: "fill",
      })
      .toBuffer();
  }
  return sharp(buf)
    .extract({
      left: 0,
      top: 0,
      width: Math.min(w, expectedWidth),
      height: Math.min(h, maxHeight),
    })
    .toBuffer();
}

async function sliceAndStitch(
  cdp: CDPSession,
  signal: AbortSignal,
  width: number,
  height: number,
  opts: ResolvedOptions,
  log: ScreenshotLogger,
): Promise<Buffer> {
  const targetWidth = Math.min(width, opts.maxWidthPx);
  const targetHeight = Math.min(height, opts.maxTotalHeightPx);
  if (width > opts.maxWidthPx) {
    log.warn(
      `Page width (${width}px) exceeds limit (${opts.maxWidthPx}px); truncating width to ${targetWidth}px.`,
    );
  }
  if (height > opts.maxTotalHeightPx) {
    log.warn(
      `Page height (${height}px) exceeds limit (${opts.maxTotalHeightPx}px); truncating height to ${targetHeight}px.`,
    );
  }

  const composites: { input: Buffer; top: number; left: number }[] = [];
  for (let y = 0; y < targetHeight; y += opts.sliceHeightPx) {
    signal.throwIfAborted();
    const clipHeight = Math.min(opts.sliceHeightPx, targetHeight - y);
    const rawSlice = await captureClippedPngSlice(
      cdp,
      signal,
      y,
      targetWidth,
      clipHeight,
    );
    const fitted = await fitSliceToBounds(
      rawSlice,
      targetWidth,
      clipHeight,
      targetHeight - y,
    );
    composites.push({ input: fitted, top: y, left: 0 });
  }

  signal.throwIfAborted();
  return sharp({
    create: {
      width: targetWidth,
      height: targetHeight,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .composite(composites)
    .jpeg({ quality: DEFAULT_JPEG_QUALITY })
    .toBuffer();
}

async function captureTopFallback(
  cdp: CDPSession,
  signal: AbortSignal,
  width: number,
  height: number,
  opts: ResolvedOptions,
): Promise<Buffer> {
  const clipWidth = Math.min(width, opts.maxWidthPx);
  const clipHeight = Math.min(height, opts.oneshotMaxPx);
  const { data } = await sendCdpWithAbort<CaptureScreenshotResult>(
    cdp,
    signal,
    "Page.captureScreenshot",
    {
      format: "jpeg",
      quality: DEFAULT_JPEG_QUALITY,
      captureBeyondViewport: true,
      fromSurface: true,
      clip: { x: 0, y: 0, width: clipWidth, height: clipHeight, scale: 1 },
    },
  );
  return Buffer.from(data, "base64");
}

/**
 * Captures a page screenshot as a JPEG buffer. When `fullPage` is enabled and the
 * page height exceeds `oneshotMaxPx`, slices vertically over CDP (staying under
 * `maxWidthPx` and `maxTotalHeightPx`) and stitches with sharp to avoid
 * renderer crashes and JPEG dimension limits.
 */
export async function capturePageScreenshot(
  page: Page,
  options: ScreenshotOptions,
  log: ScreenshotLogger,
  signal: AbortSignal,
): Promise<Buffer> {
  const opts = resolveOptions(options);

  if (!options.fullPage) {
    return viewportOrStandardCapture(page, false, signal);
  }

  const outcome = await withCDPSession(page, signal, async (cdp) => {
    let width = 0;
    let height = 0;
    try {
      const metrics = await sendCdpWithAbort<LayoutMetricsResult>(
        cdp,
        signal,
        "Page.getLayoutMetrics",
      );
      ({ width, height } = resolveContentDimensions(metrics));
    } catch (metricsError) {
      if (signal.aborted) {
        throw metricsError;
      }
      log.warn(
        `Failed to read Page.getLayoutMetrics; falling back to Playwright fullPage capture. Reason: ${metricsError}`,
      );
      return { kind: "playwright" as const, fullPage: true };
    }

    if (width <= 0 || height <= 0 || height <= opts.oneshotMaxPx) {
      return { kind: "playwright" as const, fullPage: true };
    }

    try {
      const buffer = await sliceAndStitch(
        cdp,
        signal,
        width,
        height,
        opts,
        log,
      );
      return { kind: "buffer" as const, buffer };
    } catch (sliceError) {
      if (signal.aborted) {
        throw sliceError;
      }
      log.warn(
        `Failed full-page sliced screenshot; falling back to top capture. Reason: ${sliceError}`,
      );
      try {
        const buffer = await captureTopFallback(
          cdp,
          signal,
          width,
          height,
          opts,
        );
        return { kind: "buffer" as const, buffer };
      } catch (fallbackError) {
        if (signal.aborted) {
          throw fallbackError;
        }
        log.warn(
          `Clipped screenshot fallback failed; falling back to viewport capture. Reason: ${fallbackError}`,
        );
        return { kind: "playwright" as const, fullPage: false };
      }
    }
  });

  if (outcome.kind === "buffer") {
    return outcome.buffer;
  }
  return viewportOrStandardCapture(page, outcome.fullPage, signal);
}
