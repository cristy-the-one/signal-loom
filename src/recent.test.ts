import { afterEach, describe, expect, it, vi } from "vitest";
import { readHistory, recordingSource, remember, writeHistory, type Source } from "./recent";
import type { Summary } from "./types";

describe("desktop recent files", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the most recent of each kind, including decoder order and channel", () => {
    const saved: Source = { kind: "project", path: "C:/work/run.loom" };
    const log = recordingSource({
      logPath: "C:/work/drive.asc",
      mapFiles: [["power.dbc", 0], ["comfort.dbc", 3]],
    } as Summary)!;
    const history = remember(remember({ resume: true, items: [] }, saved), log);
    expect(history.items).toEqual([log, saved]);
    const updated = remember(history, { kind: "project", path: "D:/test.loom" });
    expect(updated.items.map((s) => s.path)).toEqual(["D:/test.loom", "C:/work/drive.asc"]);
    let json = "";
    vi.stubGlobal("localStorage", {
      setItem: (_: string, value: string) => { json = value; },
      getItem: () => json,
    });
    writeHistory({ ...updated, resume: false });
    expect(readHistory()).toEqual({ resume: false, items: updated.items });
    writeHistory({ resume: false, items: [] });
    expect(readHistory().items).toEqual([]);
  });

  it("ignores uploads, embedded examples, malformed channels and inaccessible storage", () => {
    expect(recordingSource({ logPath: null } as Summary)).toBeNull();
    expect(recordingSource({ logPath: "fixtures/sample.slog" } as Summary)).toBeNull();
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({
      items: [{ kind: "recording", path: "x", maps: [["a.dbc", 256]] }, null],
    }) });
    expect(readHistory().items).toEqual([]);
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("offline"); } });
    expect(readHistory().items).toEqual([]);
    expect(writeHistory({ resume: true, items: [] })).toBe(false);
  });
});
