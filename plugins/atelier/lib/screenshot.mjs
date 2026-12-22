/**
 * page.screenshot(), taken again when Chromium fails to.
 *
 * On a busy machine Chromium 153 now and then answers "Unable to capture
 * screenshot", and the next try works.
 * @param {import('playwright').Page} page
 * @param {import('playwright').PageScreenshotOptions} [options]
 * @returns {Promise<Buffer>}
 */
export async function takeScreenshot(page, options) {
  for (let triesLeft = 2; ; triesLeft--) {
    try {
      return await page.screenshot(options);
    } catch (err) {
      if (triesLeft === 0 || !/Unable to capture screenshot/.test(err?.message)) throw err;
    }
  }
}
