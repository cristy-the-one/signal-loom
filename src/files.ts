import * as api from "./api";
import { els } from "./dom";
import { basename, errText } from "./format";
import { adoptEdited, adoptSummary, applyProject, currentView } from "./project";
import { renderChrome, state } from "./state";
import { readHistory, recordingSource, remember, writeHistory, type History, type Source } from "./recent";
import { indexThen, setError, setNotice, withBusy, withIndex, withProjectIndex } from "./status";

let history: History = api.inTauri() ? readHistory() : { resume: false, items: [] };

function persist(next: History): void {
  history = next;
  if (!writeHistory(next)) setNotice("Could not save recent files on this device.");
}

function rememberFile(source: Source | null): void {
  if (api.inTauri() && source) persist(remember(history, source));
}

export function recentSources(): readonly Source[] {
  return history.items;
}

export async function reopen(source: Source, startup = false): Promise<boolean> {
  if (state.busy || !confirmReplaceDeck()) return false;
  const label = `Reopening ${basename(source.path)}`;
  try {
    if (source.kind === "project") {
      const result = await withProjectIndex(label, () => api.beginProject(source.path));
      applyProject(result, source.path);
    } else {
      const summary = await withIndex(label, () => api.beginReopenRecording(source.path, source.maps));
      adoptSummary(summary, "fresh");
    }
    rememberFile(source);
    return true;
  } catch (error) {
    const cancelled = error instanceof api.ApiError && error.kind === "cancelled";
    if (startup && !cancelled) persist({ ...history, resume: false });
    const suffix = startup && !cancelled ? " Automatic reopening is paused. Retry from Open log." : "";
    setNotice(cancelled ? "Reopening cancelled." : `Could not reopen ${basename(source.path)}. ${errText(error)}${suffix}`);
    return false;
  }
}

export async function resumeStartup(): Promise<boolean> {
  return history.resume && history.items.length > 0 && reopen(history.items[0], true);
}

function renderRecent(): void {
  els.recentFiles.hidden = history.items.length === 0;
  els.resumeStartup.checked = history.resume;
  els.recentItems.replaceChildren(...history.items.map((source) => {
    const button = document.createElement("button");
    button.type = "button";
    const name = document.createElement("strong");
    name.textContent = basename(source.path);
    const detail = document.createElement("span");
    const maps = source.kind === "recording" ? source.maps.map(([path, channel]) =>
      basename(path) + (channel ? ` (ch ${channel})` : "")) : [];
    detail.textContent = source.kind === "project" ? "Saved project" : maps.join(" + ") || "Recording";
    button.title = [source.path, ...(source.kind === "recording" ? source.maps.map(([p]) => p) : [])].join("\n");
    button.append(name, detail);
    button.addEventListener("click", () => void reopen(source));
    return button;
  }));
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export const LOG_FILTERS: FileFilter[] = [
  { name: "Logs", extensions: ["slog", "slbin", "csv", "txt", "log", "asc", "blf"] },
];
const MAP_FILTERS: FileFilter[] = [{ name: "Signal map", extensions: ["dbc", "json"] }];
const PROJECT_FILTERS: FileFilter[] = [{ name: "Signal Loom project", extensions: ["loom"] }];

/**
 * Asks for a file: the native picker in the desktop shell. In the browser it opens the hidden file input
 * instead and returns null; the input's change event carries on from there.
 */
export async function pickPath(
  input: HTMLInputElement,
  filters: FileFilter[],
  mode?: "add" | "open",
): Promise<string | null> {
  if (!api.inTauri()) {
    input.dataset.mode = mode ?? "open";
    input.click();
    return null;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ multiple: false, filters });
  if (typeof picked === "string") return picked;
  if (Array.isArray(picked)) return picked[0] ?? null;
  return null;
}

/** Asks where to write a file, in the desktop shell. */
export async function pickSavePath(defaultPath: string, filter: FileFilter): Promise<string | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  return save({ defaultPath, filters: [filter] });
}

/** The path with the extension a save dialog may have left off. */
export function withExtension(path: string, extension: string): string {
  return path.toLowerCase().endsWith(extension) ? path : path + extension;
}

/** Hands text to the browser as a download. */
export function download(name: string, text: string, type = "application/json"): void {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // Revoking at once can cancel the download before it starts.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Runs the file input's handler on its chosen file, then empties the input so the same file can be chosen again. */
export function onFile(input: HTMLInputElement, handle: (file: File, mode: "replace" | "add") => void): void {
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    const mode = input.dataset.mode === "add" ? "add" : "replace";
    delete input.dataset.mode;
    input.value = "";
    if (file) handle(file, mode);
  });
}

export function mapChannel(): number {
  const value = Number(els.dbcChannel.value);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(255, Math.round(value));
}

/**
 * A new log replaces the open deck. `action` is the question.
 * When the deck is clean, only an action that always replaces (capture) asks.
 */
export function confirmReplaceDeck(action = "Replace it?"): boolean {
  if (!state.summary) return true;
  const marks = state.bookmarks.length;
  const notes = state.notes.length;
  const clean = !state.dirty && marks === 0 && notes === 0;
  if (clean && action === "Replace it?") return true;
  const parts = [
    state.dirty ? "unsaved changes" : "",
    marks === 1 ? "1 bookmark" : marks > 1 ? `${marks} bookmarks` : "",
    notes === 1 ? "1 note" : notes > 1 ? `${notes} notes` : "",
  ].filter(Boolean);
  const lead = parts.length > 0 ? `This deck has ${parts.join(" and ")}. ` : "";
  return window.confirm(`${lead}${action}`);
}

/** Indexes in the background, then adopts the result as a new log or as an edit to the current one. */
function indexInto(label: string, start: () => Promise<void>, as: "fresh" | "edit"): Promise<void> {
  if (as === "fresh" && !confirmReplaceDeck()) return Promise.resolve();
  return indexThen(label, start, (summary) => {
    if (as === "fresh") adoptSummary(summary, "fresh");
    else adoptEdited(summary);
    rememberFile(recordingSource(summary));
  });
}

/** Opens a project in the background, then applies it. `path` is where it was saved, null for an upload. */
async function openProjectJob(label: string, start: () => Promise<void>, path: string | null): Promise<void> {
  if (!confirmReplaceDeck()) return;
  try {
    applyProject(await withProjectIndex(label, start), path);
    if (path) rememberFile({ kind: "project", path });
  } catch (err) {
    setError(errText(err), "action");
  }
}

export async function loadSample(): Promise<void> {
  if (!confirmReplaceDeck()) return;
  await withBusy("Indexing cluster sample", async () => {
    adoptSummary(await api.openSample(), "fresh");
  });
}

export async function openLog(): Promise<void> {
  const path = await pickPath(els.fileLog, LOG_FILTERS);
  if (!path) return;
  await indexInto(`Indexing ${basename(path)}`, () => api.beginOpen(path), "fresh");
}

async function openMap(): Promise<void> {
  const path = await pickPath(els.fileMap, MAP_FILTERS);
  if (!path) return;
  await indexInto(`Decoding ${basename(path)}`, () => api.beginMap(path), "edit");
}

async function addMap(): Promise<void> {
  const path = await pickPath(els.fileMap, MAP_FILTERS, "add");
  if (!path) return;
  await indexInto(`Adding ${basename(path)}`, () => api.beginAddMap(path, mapChannel()), "edit");
}

export async function openProject(): Promise<void> {
  const path = await pickPath(els.fileProject, PROJECT_FILTERS);
  if (!path) return;
  await openProjectPath(path);
}

async function openProjectPath(path: string): Promise<void> {
  await openProjectJob(`Opening ${basename(path)}`, () => api.beginProject(path), path);
}

async function openProjectText(name: string, json: string): Promise<void> {
  await openProjectJob(`Opening ${name}`, () => api.beginProjectJson(json), null);
}

export async function saveProject(asNew: boolean): Promise<void> {
  if (!state.summary) {
    setError("Nothing to save yet.", "action");
    return;
  }
  const view = currentView();
  if (!api.inTauri()) {
    const name = basename(state.projectPath ?? "session.loom");
    await withBusy("Saving project", async () => {
      download(name, await api.projectJson(view));
      if (!state.projectPath) state.projectPath = name;
      state.dirty = false;
      renderChrome();
      setNotice(`Saved ${name}.`, { kind: "save" });
    });
    return;
  }
  let path = asNew ? null : state.projectPath;
  if (!path) path = await pickSavePath(state.projectPath ?? "session.loom", PROJECT_FILTERS[0]);
  if (!path) return;
  const target = withExtension(path, ".loom");
  await withBusy("Saving project", async () => {
    await api.writeProject(target, view);
    state.projectPath = target;
    rememberFile({ kind: "project", path: target });
    state.dirty = false;
    renderChrome();
    setNotice(`Saved ${basename(target)}.`, { kind: "save" });
  });
}

async function ingestFile(file: File, mode: "replace" | "add" = "replace"): Promise<void> {
  const name = file.name.toLowerCase();
  if (name.endsWith(".loom")) {
    await openProjectText(file.name, await file.text());
    return;
  }
  if (name.endsWith(".json") && mode !== "add") {
    const text = await file.text();
    if (text.includes('"format"') && text.includes("signal-loom")) {
      await openProjectText(file.name, text);
    } else {
      await withBusy(`Indexing ${file.name}`, async () => {
        adoptEdited(await api.openMapJson(text));
      });
    }
    return;
  }
  await withBusy(`Indexing ${file.name}`, async () => {
    if (name.endsWith(".dbc") || name.endsWith(".json")) {
      const text = await file.text();
      const summary = mode === "add"
        ? await api.addMapJson(text, mapChannel())
        : await api.openMapJson(text);
      adoptEdited(summary);
      return;
    }
    adoptSummary(await api.openBytes(file.name, await file.arrayBuffer()), "fresh");
  });
}

function isMapName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".dbc") || lower.endsWith(".json");
}

async function ingestFiles(fileList: FileList | File[]): Promise<void> {
  const files = Array.from(fileList);
  if (files.length === 0) return;
  if (files.length === 1) {
    await ingestFile(files[0]);
    return;
  }
  const project = files.find((f) => f.name.toLowerCase().endsWith(".loom"));
  if (project) {
    await ingestFile(project);
    return;
  }
  const logs = files.filter((f) => !isMapName(f.name));
  const maps = files.filter((f) => isMapName(f.name));
  if (logs[0]) await ingestFile(logs[0]);
  for (let i = 0; i < maps.length; i += 1) {
    await ingestFile(maps[i], i === 0 ? "replace" : "add");
  }
}

async function ingestPath(path: string, mapMode: "replace" | "add" = "replace"): Promise<void> {
  const lower = path.toLowerCase();
  if (lower.endsWith(".loom")) {
    await openProjectPath(path);
    return;
  }
  if (lower.endsWith(".dbc") || lower.endsWith(".json")) {
    if (mapMode === "add") {
      await indexInto(`Adding ${basename(path)}`, () => api.beginAddMap(path, mapChannel()), "edit");
    } else {
      await indexInto(`Decoding ${basename(path)}`, () => api.beginMap(path), "edit");
    }
    return;
  }
  await indexInto(`Indexing ${basename(path)}`, () => api.beginOpen(path), "fresh");
}

async function ingestPaths(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  if (paths.length === 1) {
    await ingestPath(paths[0]);
    return;
  }
  const project = paths.find((p) => p.toLowerCase().endsWith(".loom"));
  if (project) {
    await ingestPath(project);
    return;
  }
  const logs = paths.filter((p) => !isMapName(p));
  const maps = paths.filter((p) => isMapName(p));
  if (logs[0] && maps.length) {
    const stack: [string, number][] = maps.map((path, i) => [path, i === 0 ? 0 : mapChannel()]);
    await indexInto(`Decoding ${basename(logs[0])}`, () => api.beginReopenRecording(logs[0], stack), "fresh");
    return;
  }
  if (logs[0]) await ingestPath(logs[0]);
  for (let i = 0; i < maps.length; i += 1) {
    await ingestPath(maps[i], i === 0 ? "replace" : "add");
  }
}

export function bindFiles(): void {
  els.btnSample.addEventListener("click", () => void loadSample());
  els.openOptions.addEventListener("beforetoggle", (event) => {
    if ((event as ToggleEvent).newState !== "open") return;
    renderRecent();
    const rect = els.openMore.getBoundingClientRect();
    els.openOptions.style.top = `${rect.bottom + 7}px`;
    els.openOptions.style.left = `${Math.max(4, Math.min(rect.right - 252, window.innerWidth - 256))}px`;
  });
  els.openOptions.addEventListener("click", (event) => {
    if ((event.target as Element).closest("button")) els.openOptions.hidePopover();
  });
  els.resumeStartup.addEventListener("change", () => persist({ ...history, resume: els.resumeStartup.checked }));
  els.forgetRecent.addEventListener("click", () => persist({ ...history, items: [] }));
  els.btnOpen.addEventListener("click", () => void openLog());
  els.emptySample.addEventListener("click", () => void loadSample());
  els.emptyOpen.addEventListener("click", () => void openLog());
  els.btnDecode.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = els.decodeMenu.hidden;
    els.decodeMenu.hidden = !open;
    els.btnDecode.setAttribute("aria-expanded", open ? "true" : "false");
  });
  document.addEventListener("click", (event) => {
    if (els.actionLog.contains(event.target as Node)) return;
    els.decodeMenu.hidden = true;
    els.btnDecode.setAttribute("aria-expanded", "false");
  });
  els.btnMap.addEventListener("click", () => void openMap());
  els.btnAddMap.addEventListener("click", () => void addMap());
  els.btnProject.addEventListener("click", () => void openProject());
  els.save.addEventListener("click", () => void saveProject(false));
  onFile(els.fileLog, (file) => void ingestFile(file));
  onFile(els.fileMap, (file, mode) => void ingestFile(file, mode));
  onFile(els.fileProject, (file) => void ingestFile(file));

  let dragDepth = 0;
  const hasFiles = (event: DragEvent) =>
    Boolean(event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes("Files"));
  window.addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    els.drop.hidden = false;
  });
  window.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
  });
  window.addEventListener("dragleave", (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.drop.hidden = true;
  });
  window.addEventListener("drop", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    els.drop.hidden = true;
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) void ingestFiles(files);
  });

  if (api.inTauri()) {
    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) => {
      void getCurrentWebview().onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") els.drop.hidden = false;
        if (event.payload.type === "leave") els.drop.hidden = true;
        if (event.payload.type === "drop") {
          els.drop.hidden = true;
          if (event.payload.paths.length > 0) void ingestPaths(event.payload.paths);
        }
      });
    });
  }
}
