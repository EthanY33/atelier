// Wait in Node. The page clock is paused when recording video.
const RETRY_DELAYS_MS = [100, 300];

/**
 * page.screenshot(), taken again when Chromium fails to.
 *
 * On a busy machine Chromium 153 now and then answers "Unable to capture
 * screenshot". Back-to-back attempts can all fail before it paints again.
 * @param {import('playwright').Page} page
 * @param {import('playwright').PageScreenshotOptions} [options]
 * @returns {Promise<Buffer>}
 */
export async function takeScreenshot(page, options) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await page.screenshot(options);
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length || !/Unable to capture screenshot/.test(err?.message)) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}
