import type { Summary } from "./types";

export type Source =
  | { kind: "project"; path: string }
  | { kind: "recording"; path: string; maps: [string, number][] };

export interface History {
  resume: boolean;
  items: Source[];
}

const key = "signal-loom.recent.v1";

function isSource(value: unknown): value is Source {
  if (!value || typeof value !== "object" || !("path" in value) ||
      typeof value.path !== "string" || !value.path || !("kind" in value)) return false;
  if (value.kind === "project") return true;
  return value.kind === "recording" && "maps" in value && Array.isArray(value.maps) &&
    value.maps.every((pair) => Array.isArray(pair) && pair.length === 2 &&
      typeof pair[0] === "string" && pair[0] && Number.isInteger(pair[1]) && pair[1] >= 0 && pair[1] <= 255);
}

export function readHistory(): History {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "null");
    if (Array.isArray(data?.items)) {
      return { resume: data.resume !== false, items: data.items.filter(isSource).slice(0, 2) };
    }
  } catch {
    // Corrupt or unavailable storage must never prevent opening a recording.
  }
  return { resume: true, items: [] };
}

export function writeHistory(history: History): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(history));
    return true;
  } catch {
    return false;
  }
}

/** Keep the last recording independent of the last saved or opened project. */
export function remember(history: History, source: Source): History {
  return { ...history, items: [source, ...history.items.filter((item) => item.kind !== source.kind)] };
}

export function recordingSource(summary: Summary): Source | null {
  if (!summary.logPath || !/^(?:[a-z]:[\\/]|[\\/])/i.test(summary.logPath)) return null;
  return {
    kind: "recording",
    path: summary.logPath,
    maps: summary.mapFiles ?? (summary.mapPath ? [[summary.mapPath, 0]] : []),
  };
}
