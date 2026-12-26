import { describe, expect, it, vi } from 'vitest';
import { takeScreenshot } from '../../plugins/atelier/lib/screenshot.mjs';

const failed = () => new Error('page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot');

describe('takeScreenshot', () => {
  it.each([[0, [0]], [1, [0, 100]], [2, [0, 100, 400]]])('waits only between retries after %i capture failures', async (failures, times) => {
    vi.useFakeTimers({ now: 0 });
    try {
      const png = Buffer.from('png');
      const attempts = [];
      const screenshot = vi.fn(async () => {
        attempts.push(Date.now());
        if (attempts.length <= failures) throw failed();
        return png;
      });
      const result = takeScreenshot({ screenshot }, { type: 'png' });
      await vi.advanceTimersByTimeAsync(400);
      expect(await result).toBe(png);
      expect(attempts).toEqual(times);
      expect(screenshot.mock.calls).toEqual(times.map(() => [{ type: 'png' }]));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after three tries', async () => {
    const lastError = failed();
    const screenshot = vi.fn().mockRejectedValueOnce(failed()).mockRejectedValueOnce(failed()).mockRejectedValue(lastError);
    await expect(takeScreenshot({ screenshot })).rejects.toBe(lastError);
    expect(screenshot).toHaveBeenCalledTimes(3);
  });

  it('does not try again after any other error', async () => {
    const screenshot = vi.fn(() => Promise.reject(new Error('page.screenshot: Target page, context or browser has been closed')));
    await expect(takeScreenshot({ screenshot })).rejects.toThrow('has been closed');
    expect(screenshot).toHaveBeenCalledTimes(1);
  });
});
