import type { Page } from "patchright";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";

import type { ScreenshotOptions } from "./screenshot";
import { capturePageScreenshot } from "./screenshot";

async function solidPng(
  width: number,
  height: number,
  color: { r: number; g: number; b: number },
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: color,
    },
  })
    .png()
    .toBuffer();
}

function createMockLogger() {
  return {
    warn: vi.fn<(message: string) => void>(),
  };
}

function createMockPage(opts: {
  metrics?:
    | {
        cssContentSize?: { width?: number; height?: number };
        contentSize?: { width?: number; height?: number };
      }
    | { width: number; height: number }
    | Error;
  onCapture?: (params: {
    format?: string;
    quality?: number;
    clip?: {
      x: number;
      y: number;
      width: number;
      height: number;
      scale: number;
    };
    captureBeyondViewport?: boolean;
    fromSurface?: boolean;
  }) => Promise<Buffer>;
  onScreenshot?: (args: {
    type?: string;
    fullPage?: boolean;
    quality?: number;
  }) => Promise<Buffer>;
}) {
  const send = vi.fn(
    async (method: string, params?: Record<string, unknown>) => {
      if (method === "Page.getLayoutMetrics") {
        if (opts.metrics instanceof Error) {
          throw opts.metrics;
        }
        if (
          opts.metrics &&
          ("cssContentSize" in opts.metrics || "contentSize" in opts.metrics)
        ) {
          return opts.metrics;
        }
        const dims = (opts.metrics as
          | { width: number; height: number }
          | undefined) ?? {
          width: 1440,
          height: 1200,
        };
        return {
          cssContentSize: dims,
          contentSize: dims,
        };
      }
      if (method === "Page.captureScreenshot") {
        if (!opts.onCapture) {
          throw new Error("Unexpected Page.captureScreenshot call");
        }
        const buf = await opts.onCapture(params as never);
        return { data: buf.toString("base64") };
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  );
  const detach = vi.fn(() => Promise.resolve());
  const newCDPSession = vi.fn(async () => ({ send, detach }));
  const screenshot = vi.fn(
    async (args: { type?: string; fullPage?: boolean; quality?: number }) => {
      if (opts.onScreenshot) {
        return opts.onScreenshot(args);
      }
      return Buffer.from(`playwright:${Boolean(args.fullPage)}`);
    },
  );

  const page = {
    screenshot,
    context: () => ({ newCDPSession }),
  } as unknown as Page;

  return { page, screenshot, newCDPSession, send, detach };
}

describe("capturePageScreenshot", () => {
  it("validates positive screenshot dimension options", async () => {
    const log = createMockLogger();
    const { page } = createMockPage({});

    await expect(
      capturePageScreenshot(
        page,
        { fullPage: true, sliceHeightPx: 0 },
        log,
        new AbortController().signal,
      ),
    ).rejects.toThrow(RangeError);

    await expect(
      capturePageScreenshot(
        page,
        { fullPage: true, maxWidthPx: -10 },
        log,
        new AbortController().signal,
      ),
    ).rejects.toThrow(RangeError);

    await expect(
      capturePageScreenshot(
        page,
        { fullPage: true, sliceHeightPx: 0.5 },
        log,
        new AbortController().signal,
      ),
    ).rejects.toThrow(RangeError);
  });

  it("captures viewport directly when fullPage is false without opening a CDP session", async () => {
    const log = createMockLogger();
    const { page, screenshot, newCDPSession } = createMockPage({});

    const result = await capturePageScreenshot(
      page,
      { fullPage: false },
      log,
      new AbortController().signal,
    );

    expect(result.toString()).toBe("playwright:false");
    expect(newCDPSession).not.toHaveBeenCalled();
    expect(screenshot).toHaveBeenCalledWith({
      type: "jpeg",
      fullPage: false,
      quality: 80,
    });
    expect(log.warn).not.toHaveBeenCalled();
  });

  // Only height triggers vertical slicing; short wide pages stay on Playwright's full-page path.
  it("uses Playwright fullPage screenshot when height is within oneshotMaxPx, even on wide pages, after detaching CDP", async () => {
    const log = createMockLogger();
    let detachedBeforeScreenshot = false;
    const mock = createMockPage({
      metrics: { width: 20_000, height: 18_000 },
      onScreenshot: async () => {
        detachedBeforeScreenshot = mock.detach.mock.calls.length === 1;
        return Buffer.from("playwright:true");
      },
    });

    const result = await capturePageScreenshot(
      mock.page,
      { fullPage: true },
      log,
      new AbortController().signal,
    );

    expect(result.toString()).toBe("playwright:true");
    expect(detachedBeforeScreenshot).toBe(true);
    expect(mock.screenshot).toHaveBeenCalledWith({
      type: "jpeg",
      fullPage: true,
      quality: 80,
    });
    expect(mock.detach).toHaveBeenCalledTimes(1);
  });

  it("falls back cleanly from incomplete cssContentSize to complete contentSize", async () => {
    const log = createMockLogger();
    const { page, detach } = createMockPage({
      metrics: {
        cssContentSize: { width: 20 },
        contentSize: { width: 20, height: 80 },
      },
      onCapture: async (params) =>
        solidPng(params.clip!.width, params.clip!.height, {
          r: 50,
          g: 150,
          b: 200,
        }),
    });

    const result = await capturePageScreenshot(
      page,
      {
        fullPage: true,
        oneshotMaxPx: 40,
        sliceHeightPx: 40,
        maxTotalHeightPx: 120,
      },
      log,
      new AbortController().signal,
    );

    const meta = await sharp(result).metadata();
    expect(meta.width).toBe(20);
    expect(meta.height).toBe(80);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("slices tall full-page screenshots via CDP and stitches them with sharp into a single JPEG", async () => {
    const log = createMockLogger();
    const sliceCalls: {
      y: number;
      width: number;
      height: number;
      format?: string;
    }[] = [];
    const options: ScreenshotOptions = {
      fullPage: true,
      oneshotMaxPx: 50,
      sliceHeightPx: 40,
      maxTotalHeightPx: 120,
    };

    const colors = [
      { r: 220, g: 20, b: 20 },
      { r: 20, g: 200, b: 20 },
      { r: 20, g: 40, b: 230 },
    ];

    const { page, screenshot, detach } = createMockPage({
      metrics: { width: 20, height: 100 },
      onCapture: async (params) => {
        const clip = params.clip!;
        sliceCalls.push({
          y: clip.y,
          width: clip.width,
          height: clip.height,
          format: params.format,
        });
        expect(params.captureBeyondViewport).toBe(true);
        expect(params.fromSurface).toBe(true);
        expect(clip.scale).toBe(1);
        const idx = sliceCalls.length - 1;
        return solidPng(clip.width, clip.height, colors[idx]!);
      },
    });

    const result = await capturePageScreenshot(
      page,
      options,
      log,
      new AbortController().signal,
    );

    expect(screenshot).not.toHaveBeenCalled();
    expect(sliceCalls).toEqual([
      { y: 0, width: 20, height: 40, format: "png" },
      { y: 40, width: 20, height: 40, format: "png" },
      { y: 80, width: 20, height: 20, format: "png" },
    ]);

    const img = sharp(result);
    const meta = await img.metadata();
    expect(meta.format).toBe("jpeg");
    expect(meta.width).toBe(20);
    expect(meta.height).toBe(100);

    const { data } = await img.raw().toBuffer({ resolveWithObject: true });
    const pixel = (y: number) => {
      const offset = (y * 20 + 10) * 3;
      return [data[offset]!, data[offset + 1]!, data[offset + 2]!];
    };
    expect(pixel(15)[0]).toBeGreaterThan(150);
    expect(pixel(55)[1]).toBeGreaterThan(140);
    expect(pixel(90)[2]).toBeGreaterThan(150);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("downscales HiDPI (2x DPR) slices instead of cropping the top-left corner", async () => {
    const log = createMockLogger();

    const { page, detach } = createMockPage({
      metrics: { width: 20, height: 80 },
      onCapture: async (params) => {
        const clip = params.clip!;
        // Simulate DPR=2 returning 2x device pixels: left half red, right half blue.
        const w2 = clip.width * 2;
        const h2 = clip.height * 2;
        const left = await solidPng(clip.width, h2, { r: 220, g: 20, b: 20 });
        const right = await solidPng(clip.width, h2, { r: 20, g: 30, b: 220 });
        return sharp({
          create: {
            width: w2,
            height: h2,
            channels: 3,
            background: { r: 0, g: 0, b: 0 },
          },
        })
          .composite([
            { input: left, left: 0, top: 0 },
            { input: right, left: clip.width, top: 0 },
          ])
          .png()
          .toBuffer();
      },
    });

    const result = await capturePageScreenshot(
      page,
      {
        fullPage: true,
        oneshotMaxPx: 40,
        sliceHeightPx: 40,
        maxTotalHeightPx: 120,
      },
      log,
      new AbortController().signal,
    );

    const img = sharp(result);
    const meta = await img.metadata();
    expect(meta.width).toBe(20);
    expect(meta.height).toBe(80);

    const { data } = await img.raw().toBuffer({ resolveWithObject: true });
    const rightHalfOffset = (20 * 20 + 16) * 3;
    expect(data[rightHalfOffset + 2]!).toBeGreaterThan(150);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("caps tall and overly wide screenshots cleanly and logs warnings", async () => {
    const log = createMockLogger();
    const sliceYs: number[] = [];

    const { page, detach } = createMockPage({
      metrics: { width: 60, height: 200 },
      onCapture: async (params) => {
        const clip = params.clip!;
        sliceYs.push(clip.y + clip.height);
        return solidPng(clip.width, clip.height, { r: 100, g: 100, b: 100 });
      },
    });

    const result = await capturePageScreenshot(
      page,
      {
        fullPage: true,
        oneshotMaxPx: 50,
        sliceHeightPx: 40,
        maxTotalHeightPx: 120,
        maxWidthPx: 32,
      },
      log,
      new AbortController().signal,
    );

    expect(sliceYs).toEqual([40, 80, 120]);
    const meta = await sharp(result).metadata();
    expect(meta.width).toBe(32);
    expect(meta.height).toBe(120);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("falls back to clipped top oneshot capture when slicing fails, and viewport when clipped capture fails", async () => {
    const log1 = createMockLogger();
    const first = createMockPage({
      metrics: { width: 20, height: 100 },
      onCapture: async (params) => {
        if (params.format === "png" && params.clip!.y === 40) {
          throw new Error("slice crashed");
        }
        if (params.format === "jpeg") {
          expect(params.clip).toEqual({
            x: 0,
            y: 0,
            width: 20,
            height: 50,
            scale: 1,
          });
          return Buffer.from("top-clipped-jpeg");
        }
        return solidPng(params.clip!.width, params.clip!.height, {
          r: 1,
          g: 2,
          b: 3,
        });
      },
    });

    const res1 = await capturePageScreenshot(
      first.page,
      {
        fullPage: true,
        oneshotMaxPx: 50,
        sliceHeightPx: 40,
        maxTotalHeightPx: 120,
      },
      log1,
      new AbortController().signal,
    );
    expect(res1.toString()).toBe("top-clipped-jpeg");
    expect(log1.warn).toHaveBeenCalledTimes(1);
    expect(first.detach).toHaveBeenCalledTimes(1);

    const log2 = createMockLogger();
    const second = createMockPage({
      metrics: { width: 20, height: 100 },
      onCapture: async () => {
        throw new Error("renderer crashed");
      },
    });

    const res2 = await capturePageScreenshot(
      second.page,
      {
        fullPage: true,
        oneshotMaxPx: 50,
        sliceHeightPx: 40,
        maxTotalHeightPx: 120,
      },
      log2,
      new AbortController().signal,
    );
    expect(res2.toString()).toBe("playwright:false");
    expect(second.screenshot).toHaveBeenCalledWith({
      type: "jpeg",
      fullPage: false,
      quality: 80,
    });
    expect(log2.warn).toHaveBeenCalledTimes(2);
    expect(second.detach).toHaveBeenCalledTimes(1);
  });

  it("falls back to Playwright fullPage screenshot when Page.getLayoutMetrics fails", async () => {
    const log = createMockLogger();
    const { page, screenshot, detach } = createMockPage({
      metrics: new Error("metrics failed"),
    });

    const result = await capturePageScreenshot(
      page,
      { fullPage: true },
      log,
      new AbortController().signal,
    );

    expect(result.toString()).toBe("playwright:true");
    expect(screenshot).toHaveBeenCalledWith({
      type: "jpeg",
      fullPage: true,
      quality: 80,
    });
    expect(detach).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("stops further CDP slice requests, detaches session, and rethrows without fallback when aborted", async () => {
    const log = createMockLogger();
    const controller = new AbortController();
    let captureCount = 0;

    const { page, screenshot, detach } = createMockPage({
      metrics: { width: 20, height: 120 },
      onCapture: async (params) => {
        captureCount++;
        if (captureCount === 1) {
          controller.abort(new Error("timeout exceeded"));
        }
        return solidPng(params.clip!.width, params.clip!.height, {
          r: 10,
          g: 10,
          b: 10,
        });
      },
    });

    await expect(
      capturePageScreenshot(
        page,
        {
          fullPage: true,
          oneshotMaxPx: 50,
          sliceHeightPx: 40,
          maxTotalHeightPx: 200,
        },
        log,
        controller.signal,
      ),
    ).rejects.toThrow("timeout exceeded");

    expect(captureCount).toBe(1);
    expect(screenshot).not.toHaveBeenCalled();
    expect(detach).toHaveBeenCalledTimes(1);
  });
});
