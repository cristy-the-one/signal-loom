import { els } from "../dom";
import { formatReading, readoutFor } from "../format";
import {
  TRACE_STYLES,
  TRACE_STYLE_META,
  cycleSignalLane,
  reorderLaneIds,
  resolveTraceStyle,
} from "../lanes";
import { signalNamed } from "../model";
import { PLOT_PAD, laneDropIndexAt, plotLaneLayout, setLaneScroll, type PlotLane } from "../plot";
import { refresh, refreshOverview, setPlotted } from "../query";
import { renderDirty } from "../readout";
import { draw, renderChrome, requestDraw, state } from "../state";
import type { ConcreteTraceStyle, TraceStyle } from "../types";
import { closeColorPicker, openColorPicker } from "./color-picker";

let styleMenuSignal: string | null = null;

function closeStyleMenu(): void {
  styleMenuSignal = null;
  els.styleMenu.hidden = true;
}

function openStyleMenu(signalName: string, anchor: HTMLElement): void {
  if (styleMenuSignal === signalName && !els.styleMenu.hidden) {
    closeStyleMenu();
    return;
  }
  styleMenuSignal = signalName;
  const info = signalNamed(signalName);
  const currentOverride: TraceStyle = state.signalStyles[signalName] ?? "auto";
  const autoResolved = resolveTraceStyle(info);

  els.styleMenu.replaceChildren(
    ...TRACE_STYLES.map((style) => {
      const meta = TRACE_STYLE_META[style];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = currentOverride === style ? "style-opt is-on" : "style-opt";
      const head = document.createElement("span");
      head.className = "style-opt-name";
      head.textContent = style === "auto" ? `Auto (${TRACE_STYLE_META[autoResolved].short})` : meta.label;
      const desc = document.createElement("span");
      desc.className = "style-opt-desc";
      desc.textContent = meta.desc;
      btn.append(head, desc);
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        const next = { ...state.signalStyles };
        if (style === "auto") delete next[signalName];
        else next[signalName] = style;
        state.signalStyles = next;
        state.dirty = true;
        closeStyleMenu();
        renderDirty();
        draw();
      });
      return btn;
    }),
  );

  const rect = anchor.getBoundingClientRect();
  const menuW = 216;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuW - 8));
  const top = Math.min(rect.bottom + 4, window.innerHeight - 250);
  els.styleMenu.style.left = `${left}px`;
  els.styleMenu.style.top = `${top}px`;
  els.styleMenu.hidden = false;
}

/** What a signal's row is built from. A change to any field rebuilds the headers. */
interface SigModel {
  name: string;
  color: string;
  unit: string;
  badge: string;
  pinned: boolean;
  style: ConcreteTraceStyle;
  stylePinned: boolean;
}

interface LaneModel {
  id: string;
  title: string;
  compact: boolean;
  signals: SigModel[];
}

interface SigRow {
  name: string;
  el: HTMLElement;
  val: HTMLElement;
  reading: string;
}

interface TrackCell {
  el: HTMLElement;
  sigs: SigRow[];
  top: string;
  height: string;
}

let structureKey: string | null = null;
let cells: TrackCell[] = [];
let lanesNow: PlotLane[] = [];
let footText = "";
let bound = false;

/** A header being dragged to a new slot. `active` turns true once the pointer has travelled far enough. */
let drag: { index: number; pointerId: number; startY: number; active: boolean } | null = null;
let dropIndex: number | null = null;
let dragEndedAt = 0;

const DRAG_SLOP_PX = 5;
const DRAG_EDGE_PX = 22;

/** True right after a drag ends, so the click that follows the release does not also focus a lane. */
function justDragged(): boolean {
  return performance.now() - dragEndedAt < 250;
}

/** The lane being dragged and the slot it would drop into, for `drawPlot`'s overlay. */
export function laneDragOverlay(): { dragLaneIndex: number; dropLaneIndex: number | null } {
  return drag?.active ? { dragLaneIndex: drag.index, dropLaneIndex: dropIndex } : { dragLaneIndex: -1, dropLaneIndex: null };
}

/** Scrolls the lane stack by `dy` CSS pixels. Does nothing when every lane already fits. */
export function scrollLanesBy(dy: number): void {
  els.trackScroll.scrollTop += dy;
}

/** Scrolls just far enough to bring lane `index` fully into view. */
export function revealLane(index: number): void {
  const layout = plotLaneLayout(els.plot, lanesNow);
  const rect = layout.rects[index];
  if (!rect || layout.maxScroll === 0) return;
  const viewH = els.trackScroll.clientHeight;
  const top = rect.top - PLOT_PAD.top + layout.scroll;
  let next = layout.scroll;
  if (top < next) next = top;
  else if (top + rect.height > next + viewH) next = top + rect.height - viewH;
  if (next === layout.scroll) return;
  els.trackScroll.scrollTop = next;
  setLaneScroll(els.trackScroll.scrollTop);
  requestDraw();
}

function onDragMove(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointerId) return;
  if (!drag.active) {
    if (Math.abs(event.clientY - drag.startY) <= DRAG_SLOP_PX) return;
    drag.active = true;
    els.tracks.classList.add("is-dragging");
    els.trackRows.setPointerCapture(event.pointerId);
  }
  const view = els.trackScroll.getBoundingClientRect();
  if (event.clientY < view.top + DRAG_EDGE_PX) scrollLanesBy(-14);
  else if (event.clientY > view.bottom - DRAG_EDGE_PX) scrollLanesBy(14);
  setLaneScroll(els.trackScroll.scrollTop);
  dropIndex = laneDropIndexAt(els.plot, event.clientY, lanesNow);
  requestDraw();
}

function onDragEnd(event: PointerEvent, cancelled: boolean): void {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const ended = drag;
  drag = null;
  dropIndex = null;
  if (!ended.active) return;
  els.tracks.classList.remove("is-dragging");
  dragEndedAt = performance.now();
  if (!cancelled) {
    const ids = lanesNow.map((lane) => lane.id ?? "");
    state.laneOrder = reorderLaneIds(ids, ended.index, laneDropIndexAt(els.plot, event.clientY, lanesNow));
    state.dirty = true;
    renderDirty();
  }
  draw();
}

function bindOnce(): void {
  if (bound) return;
  bound = true;
  els.trackScroll.style.marginTop = `${PLOT_PAD.top}px`;
  els.trackFoot.style.height = `${PLOT_PAD.bottom}px`;
  els.trackScroll.addEventListener(
    "scroll",
    () => {
      setLaneScroll(els.trackScroll.scrollTop);
      requestDraw();
    },
    { passive: true },
  );
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", (event) => onDragEnd(event, false));
  window.addEventListener("pointercancel", (event) => onDragEnd(event, true));
  document.addEventListener("mousedown", (event) => {
    if (!els.styleMenu.hidden && !els.styleMenu.contains(event.target as Node)) closeStyleMenu();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !els.styleMenu.hidden) closeStyleMenu();
  });
}

function modelFor(lanes: PlotLane[]): LaneModel[] {
  const grouped = state.laneMode === "grouped";
  return lanes.map((lane) => ({
    id: lane.id ?? "",
    title: lane.title,
    compact: lane.compact === true,
    signals: lane.traces
      .filter((trace) => !trace.dashed)
      .map((trace) => {
        const signal = signalNamed(trace.name);
        const override = state.signalStyles[trace.name];
        return {
          name: trace.name,
          color: trace.color,
          unit: signal?.unit ?? "",
          badge: grouped ? (lane.badge ?? "") : "",
          pinned: (state.signalLanes[trace.name] ?? 0) > 0,
          style: resolveTraceStyle(signal, override),
          stylePinned: override != null && override !== "auto",
        };
      }),
  }));
}

function keyOf(model: LaneModel[]): string {
  return model
    .map((lane) =>
      [
        lane.id,
        lane.title,
        lane.compact ? 1 : 0,
        ...lane.signals.map((sig) =>
          [sig.name, sig.color, sig.unit, sig.badge, sig.pinned ? 1 : 0, sig.style, sig.stylePinned ? 1 : 0].join("\u0001"),
        ),
      ].join("\u0002"),
    )
    .join("\u0003");
}

function buildSigRow(sig: SigModel): SigRow {
  const el = document.createElement("div");
  el.className = "track-sig";
  el.title = `${sig.name}: click to focus it and dim the others. Click again, or press Esc, to clear.`;
  el.addEventListener("click", () => {
    if (justDragged()) return;
    state.focusedLane = null;
    state.solo = state.solo === sig.name ? null : sig.name;
    draw();
  });

  const swatch = document.createElement("button");
  swatch.type = "button";
  swatch.className = "track-swatch";
  swatch.style.background = sig.color;
  swatch.title = `Change color for ${sig.name}`;
  swatch.setAttribute("aria-label", `Change color for ${sig.name}`);
  swatch.addEventListener("click", (event) => {
    event.stopPropagation();
    closeStyleMenu();
    openColorPicker(sig.name, swatch);
  });

  const label = document.createElement("span");
  label.className = "track-name";
  label.textContent = sig.name;
  const val = document.createElement("span");
  val.className = "track-val";
  const unit = document.createElement("span");
  unit.className = "track-unit";
  unit.textContent = sig.unit;
  el.append(swatch, label, val, unit);

  if (sig.badge) {
    const laneBtn = document.createElement("button");
    laneBtn.type = "button";
    laneBtn.className = sig.pinned ? "track-lane is-pinned" : "track-lane";
    laneBtn.textContent = sig.badge;
    laneBtn.title = sig.pinned
      ? `Pinned to group ${state.signalLanes[sig.name]}. Click to move to the next track or reset to auto.`
      : `Auto-grouped on ${sig.badge}. Click to assign a custom track group.`;
    laneBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      state.signalLanes = cycleSignalLane(sig.name, state.plotted, state.signalLanes);
      state.dirty = true;
      renderDirty();
      draw();
    });
    el.append(laneBtn);
  }

  const tools = document.createElement("span");
  tools.className = "track-tools";
  const styleBtn = document.createElement("button");
  styleBtn.type = "button";
  styleBtn.className = sig.stylePinned ? "track-style is-pinned" : "track-style";
  styleBtn.textContent = TRACE_STYLE_META[sig.style].short;
  styleBtn.title = `Visualization: ${TRACE_STYLE_META[sig.style].label}. Click to change (Step, Line, Area, State bar, Logic flag, Heat strip).`;
  styleBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    openStyleMenu(sig.name, styleBtn);
  });
  const close = document.createElement("button");
  close.type = "button";
  close.className = "track-x";
  close.textContent = "×";
  close.ariaLabel = `Hide ${sig.name}`;
  close.title = `Hide ${sig.name}`;
  close.addEventListener("click", (event) => {
    event.stopPropagation();
    setPlotted(state.plotted.filter((n) => n !== sig.name));
    state.dirty = true;
    renderDirty();
    renderChrome();
    draw();
    void refresh();
    void refreshOverview();
  });
  tools.append(styleBtn, close);
  el.append(tools);

  return { name: sig.name, el, val, reading: "" };
}

function buildCell(lane: LaneModel, index: number, multiLane: boolean): TrackCell {
  const el = document.createElement("div");
  el.className = lane.compact ? "track is-compact" : "track";

  const grip = document.createElement("button");
  grip.type = "button";
  grip.className = "track-grip";
  grip.hidden = !multiLane;
  const laneName = lane.title || "this track";
  grip.title = `Drag to reorder (Alt+↑/↓). Click to focus ${laneName} and dim the others.`;
  grip.setAttribute("aria-label", `Focus or reorder ${laneName}`);
  grip.addEventListener("click", (event) => {
    event.stopPropagation();
    if (justDragged()) return;
    state.solo = null;
    state.focusedLane = state.focusedLane === lane.id ? null : lane.id;
    draw();
  });

  // The whole header drags, not just the grip, apart from its own controls.
  el.addEventListener("pointerdown", (event) => {
    if (!multiLane || event.button !== 0) return;
    const control = (event.target as HTMLElement).closest("button");
    if (control && control !== grip) return;
    drag = { index, pointerId: event.pointerId, startY: event.clientY, active: false };
  });

  const sigBox = document.createElement("div");
  sigBox.className = "track-sigs";
  const sigs = lane.signals.map(buildSigRow);
  sigBox.append(...sigs.map((row) => row.el));
  el.append(grip, sigBox);
  return { el, sigs, top: "", height: "" };
}

function px(value: number): string {
  return `${Math.round(value * 100) / 100}px`;
}

/**
 * Renders one header per lane beside the plot: swatch, name, the reading at the playhead, and on hover
 * the style and hide controls. The header column is also the lanes' scrollbar, so call this before
 * `drawPlot`. Rows are rebuilt only when their structure changes; readings and focus are patched in place.
 */
export function renderTracks(lanes: PlotLane[], mathValues?: ReadonlyMap<string, number>): void {
  bindOnce();
  lanesNow = lanes;
  if (state.plotted.length === 0 || lanes.length === 0) {
    els.tracks.hidden = true;
    closeStyleMenu();
    closeColorPicker();
    if (structureKey !== "") {
      structureKey = "";
      cells = [];
      els.trackRows.replaceChildren();
    }
    drag = null;
    dropIndex = null;
    setLaneScroll(0);
    return;
  }
  els.tracks.hidden = false;

  const model = modelFor(lanes);
  const key = `${state.laneMode}\u0004${keyOf(model)}`;
  if (key !== structureKey) {
    structureKey = key;
    drag = null;
    dropIndex = null;
    els.tracks.classList.remove("is-dragging");
    cells = model.map((lane, index) => buildCell(lane, index, model.length > 1));
    els.trackRows.replaceChildren(...cells.map((cell) => cell.el));
  }

  // The scroll box is as tall as the plot's lane area, so its scroll range is exactly the lanes' overflow.
  const layout = plotLaneLayout(els.plot, lanes);
  els.trackRows.style.height = px(layout.contentH);
  setLaneScroll(els.trackScroll.scrollTop);

  const heldByName = new Map(state.held.map((item) => [item.name, item]));
  const soloName = state.solo && state.plotted.includes(state.solo) ? state.solo : null;
  const viewH = els.trackScroll.clientHeight;
  const scrollTop = els.trackScroll.scrollTop;
  let firstShown = 0;
  let lastShown = 0;

  layout.rects.forEach((rect, index) => {
    const cell = cells[index];
    const lane = lanes[index];
    const contentTop = rect.top - PLOT_PAD.top + layout.scroll;
    const top = px(contentTop);
    const height = px(rect.height);
    if (cell.top !== top) {
      cell.top = top;
      cell.el.style.top = top;
    }
    if (cell.height !== height) {
      cell.height = height;
      cell.el.style.height = height;
    }
    if (contentTop + rect.height > scrollTop + 1 && contentTop < scrollTop + viewH - 1) {
      if (firstShown === 0) firstShown = index + 1;
      lastShown = index + 1;
    }
    cell.el.classList.toggle("is-focused", lane.focused === true);
    cell.el.classList.toggle("is-dim", lane.dimmed === true);
    cell.el.classList.toggle("is-hover", state.hoverLane === index);
    cell.el.classList.toggle("is-dragged", drag?.active === true && drag.index === index);

    for (const row of cell.sigs) {
      const held = heldByName.get(row.name);
      const readout = readoutFor(signalNamed(row.name));
      const mathVal = held ? undefined : mathValues?.get(row.name);
      const reading = held
        ? held.label
          ? `${formatReading(held.value, readout).trim()} ${held.label}`
          : formatReading(held.value, readout).trim()
        : mathVal != null
          ? formatReading(mathVal, readout).trim()
          : "—";
      if (row.reading !== reading) {
        row.reading = reading;
        row.val.textContent = reading;
      }
      row.el.classList.toggle("is-solo", row.name === soloName);
      row.el.classList.toggle("is-dim", soloName != null && row.name !== soloName && lane.dimmed !== true);
    }
  });

  const count = state.plotted.length;
  const nextFoot =
    layout.maxScroll > 0
      ? `tracks ${firstShown}–${lastShown} of ${lanes.length}`
      : `${count} ${count === 1 ? "signal" : "signals"}`;
  if (nextFoot !== footText) {
    footText = nextFoot;
    els.trackFoot.textContent = nextFoot;
    els.trackFoot.title =
      layout.maxScroll > 0 ? "Scroll the track list, or hold Ctrl and scroll over the plot, to see the rest." : "";
  }
}
