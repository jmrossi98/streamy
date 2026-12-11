import { describe, expect, it, vi } from "vitest";

vi.mock("../jellyfin", () => ({ findJellyfinEpisodeItemId: vi.fn(), findJellyfinMovieItemId: vi.fn() }));
vi.mock("../sportarr", () => ({ findJellyfinRecordingItemId: vi.fn(), getSportarrEvent: vi.fn() }));

import { untilFound } from "../streamItemId";

describe("untilFound", () => {
  it("waits for an item Jellyfin is still scanning in (All Stars S2E1, 2026-12-10)", async () => {
    const answers = [null, null, "item-1"];
    const sleep = vi.fn(async () => {});
    expect(await untilFound(async () => answers.shift() ?? null, 15_000, sleep)).toBe("item-1");
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("answers at once when the item is there", async () => {
    const sleep = vi.fn(async () => {});
    expect(await untilFound(async () => "item-2", 15_000, sleep)).toBe("item-2");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("gives up when the wait runs out", async () => {
    expect(await untilFound(async () => null, 0, async () => {})).toBeNull();
  });
});
