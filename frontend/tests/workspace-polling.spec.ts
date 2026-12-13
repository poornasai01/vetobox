import { afterEach, describe, expect, it, vi } from "vitest";
import { startWorkspacePolling } from "../src/hooks/workspace-polling";

afterEach(() => vi.useRealTimers());

describe("workspace polling", () => {
  it("does not overlap requests even on focus", async () => {
    vi.useFakeTimers();
    let resolve!: (value: boolean) => void;
    const load = vi.fn(() => new Promise<boolean>(done => { resolve = done; }));
    const poll = startWorkspacePolling({ load, visible: () => true, intervalMs: 4000 });
    poll.wake();
    await vi.advanceTimersByTimeAsync(12000);
    expect(load).toHaveBeenCalledTimes(1);
    resolve(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(load).toHaveBeenCalledTimes(2);
    poll.stop();
    resolve(true);
    await vi.advanceTimersByTimeAsync(20000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("backs off after errors and resets after success", async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const poll = startWorkspacePolling({ load, visible: () => true, intervalMs: 4000 });
    await vi.advanceTimersByTimeAsync(7999);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4000);
    expect(load).toHaveBeenCalledTimes(3);
    poll.stop();
  });

  it("pauses hidden or offline and resumes on wake", async () => {
    vi.useFakeTimers();
    let visible = false;
    const load = vi.fn().mockResolvedValue(true);
    const poll = startWorkspacePolling({ load, visible: () => visible, intervalMs: 4000 });
    await vi.advanceTimersByTimeAsync(12000);
    expect(load).not.toHaveBeenCalled();
    visible = true;
    poll.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    visible = false;
    await vi.advanceTimersByTimeAsync(8000);
    expect(load).toHaveBeenCalledTimes(1);
    poll.stop();
  });
});
