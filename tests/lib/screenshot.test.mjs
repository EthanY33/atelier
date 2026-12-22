import { describe, expect, it, vi } from 'vitest';
import { takeScreenshot } from '../../plugins/atelier/lib/screenshot.mjs';

const failed = () => new Error('page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot');

describe('takeScreenshot', () => {
  it('tries again when Chromium could not take the screenshot', async () => {
    const png = Buffer.from('png');
    const screenshot = vi.fn().mockRejectedValueOnce(failed()).mockRejectedValueOnce(failed()).mockResolvedValue(png);
    expect(await takeScreenshot({ screenshot }, { type: 'png' })).toBe(png);
    expect(screenshot.mock.calls).toEqual([[{ type: 'png' }], [{ type: 'png' }], [{ type: 'png' }]]);
  });

  it('gives up after three tries', async () => {
    const screenshot = vi.fn(() => Promise.reject(failed()));
    await expect(takeScreenshot({ screenshot })).rejects.toThrow('Unable to capture screenshot');
    expect(screenshot).toHaveBeenCalledTimes(3);
  });

  it('does not try again after any other error', async () => {
    const screenshot = vi.fn(() => Promise.reject(new Error('page.screenshot: Target page, context or browser has been closed')));
    await expect(takeScreenshot({ screenshot })).rejects.toThrow('has been closed');
    expect(screenshot).toHaveBeenCalledTimes(1);
  });
});
