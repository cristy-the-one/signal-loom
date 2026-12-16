import { eachTick, fitCanvas, roundRect } from "./canvas";
import { clamp, formatReading, timeWithUnit, formatValue, type Readout } from "./format";
import { isRibbonStyle } from "./lanes";
import {
  AMBER,
  CORAL,
  CYAN,
  GREEN,
  LIME,
  MONO,
  ORANGE,
  PINK,
  PLAYHEAD,
  SANS,
  SKY,
  SURFACE,
  TEAL,
  TEXT,
  TEXT_MUTED,
  VIOLET,
  YELLOW,
} from "./theme";
import type { ConcreteTraceStyle, Point } from "./types";

export const TRACE_COLORS = [CYAN, AMBER, GREEN, CORAL, VIOLET, YELLOW, TEAL, PINK];

/** High-contrast categorical fills for discrete enum/state ribbon bars. */
const STATE_PALETTE = [
  { bg: "#2b6f91", border: "#4ec2f2", text: "#eef7fc" },
  { bg: "#2d7552", border: "#66d19a", text: "#eefcf4" },
  { bg: "#876123", border: "#e6a23c", text: "#fff7e8" },
  { bg: "#5d438c", border: "#b994ff", text: "#f6f0ff" },
  { bg: "#8a4230", border: "#ff7a59", text: "#fff1ed" },
  { bg: "#296e68", border: "#6ee0d0", text: "#ecfdfb" },
  { bg: "#7d3d60", border: "#ff8cc6", text: "#fff0f8" },
  { bg: "#5b6f2a", border: "#b6e36a", text: "#f6fce8" },
];
const STATE_NEUTRAL = { bg: "#1d262f", border: "#354452", text: "#9ab0c0" };

export interface Trace {
  name: string;
  color: string;
  points: Point[];
  min: number;
  max: number;
  dashed?: boolean;
  /** Subtle low-opacity rendering (e.g. checksums folded into a parent signal's lane). */
  muted?: boolean;
  /** Dimmed when another signal or lane is focused (still visible for timing context). */
  dimmed?: boolean;
  /** Highlighted when explicitly focused in a shared lane. */
  focused?: boolean;
  /** Where the fetched data ends; the trace stops here rather than holding its last value to the edge. */
  endT?: number;
  /** Semantic rendering style for this trace. Defaults to `"step"`. */
  style?: ConcreteTraceStyle;
  /** Optional enum `VAL_` labels used by `"state"` and `"flag"` ribbons. */
  labels?: { value: number; label: string }[];
  /** The value at the playhead as text, shown in the lane label of analog tracks. */
  reading?: string;
}

export interface PlotLane {
  id?: string;
  title: string;
  traces: Trace[];
  sharedScale: boolean;
  scaleMin: number;
  scaleMax: number;
  compact?: boolean;
  focused?: boolean;
  dimmed?: boolean;
}

export interface PlotOverlay {
  hoverT: number | null;
  cursorA: number | null;
  cursorB: number | null;
  boxZoom?: { t0: number; t1: number } | null;
  /** `key` of the lane label under the pointer, from `laneLabelAt`. */
  hoverLabel?: string | null;
  dragLaneIndex?: number;
  dropLaneIndex?: number | null;
  loupeLaneIndex?: number;
}

/** Margins around the lane area inside `#plot`; the track headers beside it line up with these. */
export const PLOT_PAD: Readonly<{ left: number; right: number; top: number; bottom: number }> = {
  left: 8,
  right: 12,
  top: 8,
  bottom: 20,
};
const PAD = PLOT_PAD;

function yForTrace(value: number, trace: Trace, top: number, height: number): number {
  const range = trace.max - trace.min;
  const pad = range === 0 ? 1 : range * 0.08;
  const lo = trace.min - pad;
  const hi = trace.max + pad;
  return top + (1 - (value - lo) / (hi - lo)) * height;
}

/** Lanes never shrink below these heights. A stack that would need to scrolls instead. */
export const MIN_COMPACT_LANE = 20;
export const MIN_NORMAL_LANE = 40;
/** Lane labels are translucent pills drawn over the traces: their height, row pitch, and the most rows a lane reserves room for. */
const LABEL_H = 17;
const LABEL_PITCH = 18;
const LABEL_ROWS_MAX = 8;

export interface LaneRect {
  lane: PlotLane;
  /** Top edge in `#plot` CSS pixels, already shifted by the layout's `scroll`. */
  top: number;
  height: number;
}

export interface LaneLayout {
  rects: LaneRect[];
  laneGap: number;
  /** Height of the whole lane stack. Taller than the plot when the lanes scroll. */
  contentH: number;
  scroll: number;
  maxScroll: number;
}

interface LabelRow {
  text: string;
  /** Reading at the playhead. Empty on ribbons, whose bars already spell the value out. */
  value: string;
  color: string | null;
  /** The signal this row stands for, or null for the title of a lane that several signals share. */
  signal: string | null;
  /** True when a click focuses this one signal rather than the whole lane. */
  solo: boolean;
  /** Index into `lane.traces`, which places the row on its band in a ribbon lane. */
  band: number;
  focused: boolean;
  dimmed: boolean;
}

/**
 * The labels a lane carries. One signal: a single pill. Several: a title pill, then one per signal so
 * each color has a name. A checksum folded into a lane gets its own row under the signal it travels with.
 */
function laneLabelRows(lane: PlotLane): LabelRow[] {
  const own = lane.traces.filter((trace) => !trace.dashed);
  const main = own.filter((trace) => !trace.muted);
  const rowFor = (trace: Trace, text: string, solo: boolean): LabelRow => ({
    text,
    value: lane.compact ? "" : (trace.reading ?? ""),
    color: trace.color,
    signal: trace.name,
    solo,
    band: lane.traces.indexOf(trace),
    focused: solo ? trace.focused === true : lane.focused === true,
    dimmed: solo ? trace.dimmed === true : false,
  });
  if (main.length === 1) {
    return [
      rowFor(main[0], lane.title || main[0].name, false),
      ...own.filter((trace) => trace.muted).map((trace) => rowFor(trace, trace.name, true)),
    ];
  }
  const rows = own.map((trace) => rowFor(trace, trace.name, true));
  if (lane.compact || !lane.title) return rows;
  const title: LabelRow = {
    text: lane.title,
    value: "",
    color: null,
    signal: null,
    solo: false,
    band: 0,
    focused: lane.focused === true,
    dimmed: false,
  };
  return [title, ...rows];
}

function minLaneHeight(lane: PlotLane): number {
  const rows = Math.min(LABEL_ROWS_MAX, Math.max(1, laneLabelRows(lane).length));
  return lane.compact
    ? Math.max(MIN_COMPACT_LANE, rows * MIN_COMPACT_LANE)
    : Math.max(MIN_NORMAL_LANE, rows * LABEL_PITCH + 4);
}

/** Splits `avail` evenly, except that no entry drops below its minimum. */
function shareWithMinimums(mins: number[], avail: number): number[] {
  const out = mins.slice();
  let open = mins.map((_, i) => i);
  let left = avail;
  while (open.length > 0) {
    const share = left / open.length;
    const pinned = open.filter((i) => mins[i] > share);
    if (pinned.length === 0) {
      for (const i of open) out[i] = share;
      break;
    }
    for (const i of pinned) left -= mins[i];
    open = open.filter((i) => mins[i] <= share);
  }
  return out;
}

/**
 * Allocates vertical pixels across lanes. Ribbon lanes take a sleek fixed band so analog tracks stay
 * spacious. When the lanes cannot all fit at a readable height, the stack grows past `plotH` and
 * `scroll` picks the part that shows.
 */
export function layoutLanes(lanes: PlotLane[], plotH: number, scroll = 0): LaneLayout {
  const n = lanes.length;
  if (n === 0) return { rects: [], laneGap: 0, contentH: 0, scroll: 0, maxScroll: 0 };
  const laneGap = n > 1 ? Math.min(5, Math.max(2, Math.floor(plotH / (n * 16)))) : 0;
  const avail = Math.max(16, plotH - laneGap * (n - 1));
  const mins = lanes.map(minLaneHeight);
  const compact: number[] = [];
  const normal: number[] = [];
  lanes.forEach((lane, i) => (lane.compact ? compact : normal).push(i));

  let heights: number[];
  if (compact.length === 0 || normal.length === 0) {
    heights = shareWithMinimums(mins, avail);
  } else {
    const band = Math.min(34, Math.max(24, Math.floor(avail * 0.12)), (avail * 0.5) / compact.length);
    heights = mins.slice();
    let used = 0;
    for (const i of compact) {
      heights[i] = Math.max(mins[i], band);
      used += heights[i];
    }
    const rest = shareWithMinimums(
      normal.map((i) => mins[i]),
      avail - used,
    );
    normal.forEach((i, k) => {
      heights[i] = rest[k];
    });
  }

  const contentH = heights.reduce((sum, h) => sum + h, 0) + laneGap * (n - 1);
  const overflow = contentH - plotH;
  const maxScroll = overflow > 0.5 ? overflow : 0;
  const at = Math.min(maxScroll, Math.max(0, scroll));
  let y = PAD.top - at;
  const rects = lanes.map((lane, i) => {
    const rect: LaneRect = { lane, top: y, height: heights[i] };
    y += heights[i] + laneGap;
    return rect;
  });
  return { rects, laneGap, contentH, scroll: at, maxScroll };
}

let laneScroll = 0;

/** Sets how far the lane stack is scrolled, in CSS pixels. The scrollbar beside the plot owns the value. */
export function setLaneScroll(px: number): void {
  laneScroll = Math.max(0, px);
}

/** The lane layout `drawPlot` uses for `lanes` at the canvas's current size and scroll position. */
export function plotLaneLayout(canvas: HTMLCanvasElement, lanes: PlotLane[]): LaneLayout {
  const rect = canvas.getBoundingClientRect();
  return layoutLanes(lanes, Math.max(1, rect.height - PAD.top - PAD.bottom), laneScroll);
}

/** Where one lane label was drawn, for pointer hit-testing. */
export interface LaneLabelHit {
  /** Stable while the lanes are: `lane:row`. */
  key: string;
  lane: number;
  signal: string | null;
  solo: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Left edge of the label's menu button, drawn only while the label is hovered. */
  menuX: number | null;
}

let labelHits: LaneLabelHit[] = [];

/** The lane label under `(clientX, clientY)` as `drawPlot` last drew them, and whether the point is on its menu button. */
export function laneLabelAt(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): { hit: LaneLabelHit; onMenu: boolean } | null {
  const bounds = canvas.getBoundingClientRect();
  const x = clientX - bounds.left;
  const y = clientY - bounds.top;
  for (const hit of labelHits) {
    if (x >= hit.x - 2 && x <= hit.x + hit.w + 6 && y >= hit.y - 1 && y <= hit.y + hit.h + 1) {
      return { hit, onMenu: hit.menuX != null && x >= hit.menuX };
    }
  }
  return null;
}

/** Index of the lane vertically containing `clientY`, or -1 when outside the plot lanes. */
export function laneAt(
  canvas: HTMLCanvasElement,
  clientY: number,
  lanes: PlotLane[],
): number {
  if (lanes.length === 0) return -1;
  const bounds = canvas.getBoundingClientRect();
  const y = clientY - bounds.top;
  if (y < PAD.top - 2 || y > bounds.height - PAD.bottom + 2) return -1;
  const { rects } = plotLaneLayout(canvas, lanes);
  for (let i = 0; i < rects.length; i += 1) {
    if (y >= rects[i].top - 2 && y <= rects[i].top + rects[i].height + 2) return i;
  }
  return -1;
}

/** Viewport clientY at the vertical center of lane `index`, or null if out of range. */
export function laneCenterClientY(
  canvas: HTMLCanvasElement,
  index: number,
  lanes: PlotLane[],
): number | null {
  if (index < 0 || index >= lanes.length) return null;
  const bounds = canvas.getBoundingClientRect();
  const { rects } = plotLaneLayout(canvas, lanes);
  const r = rects[index];
  return r ? bounds.top + r.top + r.height / 2 : null;
}

export interface LaneLoupeWindow {
  factor: number;
  t0: number;
  t1: number;
}

/**
 * Compute two nested zoom-in windows (4× and 16× deeper than `view`) centered on `focusT`,
 * allowing micro-inspection well past the normal 1 ms plot zoom floor.
 */
export function computeLaneLoupeWindows(
  view: { t0: number; t1: number },
  focusT: number,
  domain: { t0: number; t1: number },
): [LaneLoupeWindow, LaneLoupeWindow] {
  const viewSpan = Math.max(1, view.t1 - view.t0);
  const domSpan = Math.max(1, domain.t1 - domain.t0);
  const clampedFocus = clamp(focusT, domain.t0, domain.t1);

  const make = (factor: number, minUs: number): LaneLoupeWindow => {
    const span = Math.min(domSpan, Math.max(minUs, viewSpan / factor));
    let t0 = clampedFocus - span / 2;
    let t1 = t0 + span;
    if (t0 < domain.t0) {
      t0 = domain.t0;
      t1 = Math.min(domain.t1, t0 + span);
    }
    if (t1 > domain.t1) {
      t1 = domain.t1;
      t0 = Math.max(domain.t0, t1 - span);
    }
    const actualFactor = Math.max(1, Math.round(viewSpan / Math.max(1, t1 - t0)));
    return { factor: actualFactor, t0, t1 };
  };

  return [make(4, 40), make(16, 10)];
}

function refitTraceY(trace: Trace): Trace {
  let min = Infinity;
  let max = -Infinity;
  for (const point of trace.points) {
    if (!Number.isFinite(point.v)) continue;
    if (point.v < min) min = point.v;
    if (point.v > max) max = point.v;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return trace;
  if (!(max > min)) {
    const pad = Math.abs(min) > 1 ? Math.abs(min) * 0.05 : 1;
    return { ...trace, min: min - pad, max: min + pad };
  }
  return { ...trace, min, max };
}

function slicePointsForWindow(points: Point[], t0: number, t1: number): Point[] {
  if (points.length === 0) return [];
  // Find the latest sample at or before t0 so step/line continuity enters cleanly from the left edge.
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].t <= t0) lo = mid + 1;
    else hi = mid;
  }
  const start = Math.max(0, lo - 1);

  lo = start;
  hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].t <= t1) lo = mid + 1;
    else hi = mid;
  }
  const end = Math.min(points.length, lo + 1);
  return points.slice(start, end);
}

/** Draw one magnified tier of a hovered lane or lane group with automatic local Y-zoom and time ticks. */
export function drawLaneLoupe(
  canvas: HTMLCanvasElement,
  lane: PlotLane,
  win: { t0: number; t1: number },
  focusT: number,
  playhead: number,
  options?: { innerBracket?: { t0: number; t1: number }; showSampleDots?: boolean; refitY?: boolean },
): void {
  const fitted = fitCanvas(canvas);
  if (!fitted) return;
  const { ctx, w, h } = fitted;
  ctx.fillStyle = "#080c10";
  ctx.fillRect(0, 0, w, h);

  const padX = 6;
  const padTop = 18;
  const padBot = 14;
  const plotW = Math.max(1, w - padX * 2);
  const plotH = Math.max(1, h - padTop - padBot);
  const span = Math.max(1, win.t1 - win.t0);
  const xOf = (t: number) => padX + ((t - win.t0) / span) * plotW;

  // Subtle vertical & horizontal guide lines
  ctx.strokeStyle = "rgba(180, 200, 215, 0.08)";
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i += 1) {
    const gx = Math.round(padX + (plotW * i) / 4) + 0.5;
    ctx.beginPath();
    ctx.moveTo(gx, padTop);
    ctx.lineTo(gx, padTop + plotH);
    ctx.stroke();
  }
  if (!lane.compact) {
    for (let j = 1; j <= 3; j += 1) {
      const gy = Math.round(padTop + (plotH * j) / 4) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padX, gy);
      ctx.lineTo(padX + plotW, gy);
      ctx.stroke();
    }
  }

  // Highlight the footprint of Level 2 inside Level 1
  if (options?.innerBracket) {
    const bx0 = clamp(xOf(options.innerBracket.t0), padX, padX + plotW);
    const bx1 = clamp(xOf(options.innerBracket.t1), padX, padX + plotW);
    const bw = Math.max(2, bx1 - bx0);
    ctx.fillStyle = "rgba(62, 198, 255, 0.11)";
    ctx.fillRect(bx0, padTop, bw, plotH);
    ctx.strokeStyle = "rgba(62, 198, 255, 0.55)";
    ctx.lineWidth = 1;
    ctx.strokeRect(bx0 + 0.5, padTop + 0.5, Math.max(1, bw - 1), Math.max(1, plotH - 1));
  }

  // Slice traces to this tier. Window scale refits Y to those samples; full-log scale
  // keeps the lane's range so a horizontal slide does not jump the axis.
  const slicedTraces = lane.traces.map((t) => ({
    ...t,
    dimmed: false,
    points: slicePointsForWindow(t.points, win.t0, win.t1),
  }));
  const drawn = options?.refitY ? slicedTraces.map(refitTraceY) : slicedTraces;
  const scalePool = drawn.filter((trace) => !trace.muted);
  const scaleFrom = scalePool.length > 0 ? scalePool : drawn;
  const yMin = scaleFrom.length ? Math.min(...scaleFrom.map((trace) => trace.min)) : lane.scaleMin;
  const yMax = scaleFrom.length ? Math.max(...scaleFrom.map((trace) => trace.max)) : lane.scaleMax;

  ctx.save();
  ctx.beginPath();
  ctx.rect(padX, padTop, plotW, plotH);
  ctx.clip();

  if (lane.compact && slicedTraces.length > 0) {
    const count = slicedTraces.length;
    const subGap = count > 1 ? 2 : 0;
    const subH = Math.max(10, (plotH - subGap * (count - 1)) / count);
    drawn.forEach((trace, idx) => {
      drawTrace(ctx, trace, win, plotW, padTop + idx * (subH + subGap), subH, padX, false);
    });
  } else {
    for (const trace of drawn) {
      if (trace.muted) drawTrace(ctx, trace, win, plotW, padTop, plotH, padX, false);
    }
    for (const trace of drawn) {
      if (!trace.muted) {
        drawTrace(ctx, trace, win, plotW, padTop, plotH, padX, Boolean(options?.showSampleDots));
      }
    }
  }
  ctx.restore();

  // Stable lane Y scale readout on the right edge when shared-scale analog
  if (!lane.compact && lane.sharedScale && slicedTraces.length > 0) {
    ctx.font = `9px ${MONO}`;
    ctx.textAlign = "right";
    ctx.fillStyle = "rgba(155, 175, 190, 0.85)";
    ctx.textBaseline = "top";
    ctx.fillText(formatValue(yMax), padX + plotW - 2, padTop + 1);
    ctx.textBaseline = "bottom";
    ctx.fillText(formatValue(yMin), padX + plotW - 2, padTop + plotH - 1);
  }

  // Playhead line if inside the magnified window
  if (playhead >= win.t0 && playhead <= win.t1) {
    const px = xOf(playhead);
    ctx.strokeStyle = PLAYHEAD;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px + 0.5, padTop);
    ctx.lineTo(px + 0.5, padTop + plotH);
    ctx.stroke();
  }

  // Pointer focus hairline + live sample dots
  if (focusT >= win.t0 && focusT <= win.t1) {
    const fx = xOf(focusT);
    ctx.strokeStyle = "rgba(231, 238, 243, 0.7)";
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(fx + 0.5, padTop);
    ctx.lineTo(fx + 0.5, padTop + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const trace of drawn) {
      if (trace.muted) continue;
      const value = heldValue(trace.points, focusT);
      if (value == null) continue;
      const style = trace.style ?? "step";
      const y = isRibbonStyle(style) ? padTop + plotH / 2 : yForTrace(value, trace, padTop, plotH);
      ctx.fillStyle = isRibbonStyle(style) ? TEXT : trace.color;
      ctx.beginPath();
      ctx.arc(fx, y, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Compact bottom time axis (start / center / end)
  ctx.font = `9px ${MONO}`;
  ctx.fillStyle = TEXT_MUTED;
  ctx.textBaseline = "bottom";
  ctx.textAlign = "left";
  ctx.fillText(timeWithUnit(win.t0, span), padX, h - 1);
  ctx.textAlign = "right";
  ctx.fillText(timeWithUnit(win.t1, span), padX + plotW, h - 1);
}

/** Insertion slot (`0..lanes.length`) for a vertical lane drag at `clientY`. */
export function laneDropIndexAt(
  canvas: HTMLCanvasElement,
  clientY: number,
  lanes: PlotLane[],
): number {
  if (lanes.length === 0) return 0;
  const bounds = canvas.getBoundingClientRect();
  const y = clientY - bounds.top;
  const { rects } = plotLaneLayout(canvas, lanes);
  for (let i = 0; i < rects.length; i += 1) {
    if (y < rects[i].top + rects[i].height / 2) return i;
  }
  return rects.length;
}

/** Draws one translucent label pill and returns its width and where its menu button starts. */
function drawLaneLabel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  row: LabelRow,
  options: { hovered: boolean; grip: boolean; laneDimmed: boolean },
): { w: number; menuX: number | null } {
  ctx.save();
  ctx.font = `500 10px ${MONO}`;
  const padX = 6;
  const gripPad = options.grip ? 12 : 0;
  const dotPad = row.color ? 10 : 0;
  const textW = ctx.measureText(row.text).width;
  const valueW = row.value ? 8 + ctx.measureText(row.value).width : 0;
  const menuW = options.hovered && row.signal ? 16 : 0;
  const w = Math.ceil(padX * 2 + gripPad + dotPad + textW + valueW + menuW);

  if (options.laneDimmed || row.dimmed) ctx.globalAlpha = 0.56;

  // Translucent backing, so the trace underneath still reads through the label.
  ctx.fillStyle = row.focused
    ? "rgba(28, 24, 16, 0.84)"
    : options.hovered
      ? "rgba(20, 30, 40, 0.9)"
      : "rgba(14, 21, 28, 0.72)";
  ctx.strokeStyle = row.focused
    ? "rgba(230, 162, 60, 0.85)"
    : options.hovered
      ? "rgba(230, 162, 60, 0.55)"
      : "rgba(180, 210, 232, 0.24)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  roundRect(ctx, x + 0.5, y + 0.5, w, LABEL_H, 3);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "rgba(255, 255, 255, 0.06)";
  ctx.fillRect(x + 2, y + 1, Math.max(0, w - 4), 1);

  if (options.grip) {
    ctx.fillStyle = options.hovered || row.focused ? AMBER : "rgba(155, 175, 190, 0.55)";
    for (let r = 0; r < 3; r += 1) {
      ctx.fillRect(x + 5, y + 4 + r * 3.5, 1.5, 1.5);
      ctx.fillRect(x + 8, y + 4 + r * 3.5, 1.5, 1.5);
    }
  }
  if (row.color) {
    ctx.fillStyle = row.color;
    ctx.fillRect(x + padX + gripPad, y + 5.5, 5, 6);
  }

  const midY = y + LABEL_H / 2 + 0.5;
  let cx = x + padX + gripPad + dotPad;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = row.focused ? "#fff4dc" : "#e7eef3";
  ctx.fillText(row.text, cx, midY);
  cx += textW;
  if (row.value) {
    ctx.fillStyle = row.focused ? "rgba(255, 244, 220, 0.78)" : "rgba(159, 196, 224, 0.92)";
    ctx.fillText(row.value, cx + 8, midY);
    cx += valueW;
  }
  let menuX: number | null = null;
  if (menuW > 0) {
    menuX = cx + 3;
    ctx.fillStyle = AMBER;
    for (let d = 0; d < 3; d += 1) ctx.fillRect(cx + 6 + d * 3.5, midY - 1, 1.6, 1.6);
  }
  ctx.restore();
  return { w, menuX };
}

export function drawPlot(
  canvas: HTMLCanvasElement,
  view: { t0: number; t1: number },
  playhead: number,
  traces: Trace[],
  overlay: PlotOverlay,
  lanes?: PlotLane[],
): void {
  const fitted = fitCanvas(canvas);
  if (!fitted) return;
  const { ctx, w, h } = fitted;
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, SURFACE);
  bg.addColorStop(1, "#09111c");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const plotW = Math.max(1, w - PAD.left - PAD.right);
  const plotH = Math.max(1, h - PAD.top - PAD.bottom);
  const span = Math.max(1, view.t1 - view.t0);
  const xOf = (t: number) => PAD.left + ((t - view.t0) / span) * plotW;

  const effectiveLanes: PlotLane[] =
    lanes && lanes.length > 0
      ? lanes
      : [
          {
            title: "",
            traces,
            sharedScale: traces.length === 1,
            scaleMin: traces[0]?.min ?? 0,
            scaleMax: traces[0]?.max ?? 1,
            compact: traces.length > 0 && traces.every((t) => isRibbonStyle(t.style ?? "step")),
          },
        ];
  const multiLane = effectiveLanes.length > 1;
  const { rects, laneGap } = layoutLanes(effectiveLanes, plotH, laneScroll);
  const offscreen = (rect: LaneRect) => rect.top + rect.height < PAD.top || rect.top > PAD.top + plotH;
  labelHits = [];

  ctx.save();
  ctx.beginPath();
  ctx.rect(PAD.left, PAD.top, plotW, plotH);
  ctx.clip();

  if (!multiLane) {
    if (!rects[0]?.lane.compact) {
      ctx.strokeStyle = "rgba(180, 200, 210, 0.07)";
      ctx.lineWidth = 1;
      for (let i = 1; i < 4; i += 1) {
        const y = PAD.top + (plotH * i) / 4;
        ctx.beginPath();
        ctx.moveTo(PAD.left, y + 0.5);
        ctx.lineTo(PAD.left + plotW, y + 0.5);
        ctx.stroke();
      }
    }
  } else {
    for (let k = 0; k < rects.length; k += 1) {
      if (offscreen(rects[k])) continue;
      const { lane, top: laneTop, height: laneH } = rects[k];
      if (lane.compact) {
        ctx.fillStyle = "rgba(18, 25, 32, 0.52)";
        ctx.fillRect(PAD.left, laneTop, plotW, laneH);
      } else if (k % 2 === 1) {
        ctx.fillStyle = "rgba(255, 255, 255, 0.015)";
        ctx.fillRect(PAD.left, laneTop, plotW, laneH);
      }
      if (k > 0) {
        const sepY = Math.round(laneTop - laneGap / 2) + 0.5;
        ctx.strokeStyle = "rgba(150, 175, 195, 0.22)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(PAD.left, sepY);
        ctx.lineTo(PAD.left + plotW, sepY);
        ctx.stroke();
      }
      if (!lane.compact) {
        const midY = Math.round(laneTop + laneH / 2) + 0.5;
        ctx.strokeStyle = "rgba(180, 200, 210, 0.05)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(PAD.left, midY);
        ctx.lineTo(PAD.left + plotW, midY);
        ctx.stroke();
      }
    }
  }

  ctx.strokeStyle = "rgba(180, 200, 210, 0.045)";
  ctx.lineWidth = 1;
  eachTick(view.t0, view.t1, (t) => {
    const x = xOf(t);
    ctx.beginPath();
    ctx.moveTo(x + 0.5, PAD.top);
    ctx.lineTo(x + 0.5, PAD.top + plotH);
    ctx.stroke();
  });

  for (let k = 0; k < rects.length; k += 1) {
    if (offscreen(rects[k])) continue;
    const { lane, top: laneTop, height: laneH } = rects[k];
    const isDragged = overlay.dragLaneIndex === k;
    ctx.save();
    ctx.beginPath();
    ctx.rect(PAD.left, laneTop, plotW, laneH);
    ctx.clip();

    if (lane.focused) {
      ctx.fillStyle = "rgba(230, 162, 60, 0.055)";
      ctx.fillRect(PAD.left, laneTop, plotW, laneH);
      ctx.fillStyle = AMBER;
      ctx.fillRect(PAD.left, laneTop + 1, 2.5, Math.max(0, laneH - 2));
    } else if (multiLane && overlay.loupeLaneIndex === k) {
      ctx.fillStyle = "rgba(62, 198, 255, 0.05)";
      ctx.fillRect(PAD.left, laneTop, plotW, laneH);
      ctx.fillStyle = CYAN;
      ctx.fillRect(PAD.left, laneTop + 1, 2, Math.max(0, laneH - 2));
    }

    const laneAlpha = isDragged ? 0.35 : lane.dimmed ? 0.26 : 1;
    ctx.save();
    ctx.globalAlpha = laneAlpha;
    if (lane.compact && lane.traces.length > 0) {
      // Ribbon fills the full compact lane height; its translucent label is drawn over it below.
      const count = lane.traces.length;
      const subGap = count > 1 ? 2 : 0;
      const subH = Math.max(8, (laneH - subGap * (count - 1)) / count);
      lane.traces.forEach((trace, idx) => {
        drawTrace(ctx, trace, view, plotW, laneTop + idx * (subH + subGap), subH);
      });
    } else {
      // Draw muted/dimmed traces behind primary focused traces
      for (const trace of lane.traces) {
        if (trace.muted || trace.dimmed) drawTrace(ctx, trace, view, plotW, laneTop, laneH);
      }
      for (const trace of lane.traces) {
        if (!trace.muted && !trace.dimmed) {
          drawTrace(ctx, trace, view, plotW, laneTop, laneH, PAD.left, false, lane.traces.length === 1);
        }
      }
    }
    ctx.restore();

    // Lane labels go on top of the traces. They are see-through, so they cost the plot no room.
    if (laneH >= LABEL_H + 1) {
      const rows = laneLabelRows(lane);
      const bands = Math.max(1, lane.traces.length);
      const bandGap = bands > 1 ? 2 : 0;
      const bandH = Math.max(8, (laneH - bandGap * (bands - 1)) / bands);
      rows.forEach((row, idx) => {
        if (!row.text) return;
        let rowY: number;
        if (!lane.compact) rowY = laneTop + 3 + idx * LABEL_PITCH;
        else if (rows.length === 1) rowY = laneTop + Math.max(2, Math.floor((laneH - LABEL_H) / 2));
        else rowY = laneTop + row.band * (bandH + bandGap) + Math.max(0, Math.floor((bandH - LABEL_H) / 2));
        if (idx > 0 && rowY + LABEL_H > laneTop + laneH + 0.5) return;
        const key = `${k}:${idx}`;
        const labelX = PAD.left + 4;
        const drawn = drawLaneLabel(ctx, labelX, rowY, row, {
          hovered: overlay.hoverLabel === key,
          grip: multiLane && idx === 0,
          laneDimmed: lane.dimmed === true,
        });
        const visibleTop = Math.max(rowY, laneTop, PAD.top);
        const visibleBottom = Math.min(rowY + LABEL_H, laneTop + laneH, PAD.top + plotH);
        if (visibleBottom - visibleTop >= 6) {
          labelHits.push({
            key,
            lane: k,
            signal: row.signal,
            solo: row.solo,
            x: labelX,
            y: visibleTop,
            w: drawn.w,
            h: visibleBottom - visibleTop,
            menuX: drawn.menuX,
          });
        }
      });
    }

    if (!lane.compact && lane.sharedScale && lane.traces.length > 0 && laneH >= 32) {
      ctx.font = `10px ${MONO}`;
      ctx.textAlign = "right";
      ctx.fillStyle = lane.dimmed ? "rgba(139, 154, 166, 0.32)" : "rgba(139, 154, 166, 0.82)";
      ctx.textBaseline = "top";
      ctx.fillText(formatValue(lane.scaleMax), PAD.left + plotW - 4, laneTop + 3);
      ctx.textBaseline = "bottom";
      ctx.fillText(formatValue(lane.scaleMin), PAD.left + plotW - 4, laneTop + laneH - 2);
    }
    ctx.restore();
  }

  // Horizontal amber insertion bar while dragging a lane to reorder
  if (overlay.dropLaneIndex != null && rects.length > 1) {
    const idx = Math.max(0, Math.min(rects.length, overlay.dropLaneIndex));
    const lineY =
      idx === 0
        ? rects[0].top + 1
        : idx >= rects.length
          ? rects[rects.length - 1].top + rects[rects.length - 1].height - 1
          : Math.round(rects[idx].top - laneGap / 2);
    ctx.strokeStyle = AMBER;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(PAD.left, lineY);
    ctx.lineTo(PAD.left + plotW, lineY);
    ctx.stroke();
  }

  if (overlay.boxZoom) {
    const bx0 = xOf(Math.min(overlay.boxZoom.t0, overlay.boxZoom.t1));
    const bx1 = xOf(Math.max(overlay.boxZoom.t0, overlay.boxZoom.t1));
    const bw = Math.max(1, bx1 - bx0);
    ctx.fillStyle = "rgba(62, 198, 255, 0.14)";
    ctx.fillRect(bx0, PAD.top, bw, plotH);
    ctx.strokeStyle = "rgba(62, 198, 255, 0.85)";
    ctx.lineWidth = 1;
    ctx.strokeRect(bx0 + 0.5, PAD.top + 0.5, Math.max(1, bw - 1), plotH - 1);
  }

  drawCursor(ctx, overlay.cursorA, view, plotW, plotH, YELLOW);
  drawCursor(ctx, overlay.cursorB, view, plotW, plotH, GREEN);

  if (overlay.hoverT != null && overlay.hoverT >= view.t0 && overlay.hoverT <= view.t1) {
    const x = xOf(overlay.hoverT);
    ctx.strokeStyle = "rgba(231, 238, 243, 0.45)";
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(x + 0.5, PAD.top);
    ctx.lineTo(x + 0.5, PAD.top + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const rect of rects) {
      if (offscreen(rect)) continue;
      const { lane, top: laneTop, height: laneH } = rect;
      for (const trace of lane.traces) {
        const value = heldValue(trace.points, overlay.hoverT);
        if (value == null) continue;
        const style = trace.style ?? "step";
        const y = isRibbonStyle(style) ? laneTop + laneH / 2 : yForTrace(value, trace, laneTop, laneH);
        ctx.fillStyle = isRibbonStyle(style) ? TEXT : trace.color;
        ctx.beginPath();
        ctx.arc(x, y, 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  if (playhead >= view.t0 && playhead <= view.t1) {
    const x = xOf(playhead);
    ctx.strokeStyle = "rgba(255, 77, 46, 0.35)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(x, PAD.top);
    ctx.lineTo(x, PAD.top + plotH);
    ctx.stroke();
    ctx.strokeStyle = PLAYHEAD;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + 0.5, PAD.top);
    ctx.lineTo(x + 0.5, PAD.top + plotH);
    ctx.stroke();
  }
  ctx.restore();

  ctx.fillStyle = TEXT_MUTED;
  ctx.font = `11px ${MONO}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  eachTick(view.t0, view.t1, (t) => {
    const x = xOf(t);
    const text = timeWithUnit(t, span);
    if (x + 4 + ctx.measureText(text).width <= w) ctx.fillText(text, x + 4, PAD.top + plotH + 4);
  });
}

export function heldValue(points: Point[], t: number): number | null {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? points[lo - 1].v : null;
}

export function timeOnPlot(
  canvas: HTMLCanvasElement,
  clientX: number,
  view: { t0: number; t1: number },
): number {
  const rect = canvas.getBoundingClientRect();
  const plotW = Math.max(1, rect.width - PAD.left - PAD.right);
  const u = (clientX - rect.left - PAD.left) / plotW;
  return view.t0 + clamp(u, 0, 1) * (view.t1 - view.t0);
}

export function formatHover(
  name: string,
  value: number | null,
  unit: string,
  readout: Readout,
  enumLabel?: string | null,
): string {
  const reading = value == null ? "—".padStart(readout.width) : formatReading(value, readout);
  const tail = [unit, enumLabel ? `(${enumLabel})` : ""].filter(Boolean).join(" ");
  return tail ? `${name}  ${reading} ${tail}` : `${name}  ${reading}`;
}

function drawCursor(
  ctx: CanvasRenderingContext2D,
  t: number | null,
  view: { t0: number; t1: number },
  plotW: number,
  plotH: number,
  color: string,
): void {
  if (t == null || t < view.t0 || t > view.t1) return;
  const span = Math.max(1, view.t1 - view.t0);
  const x = PAD.left + ((t - view.t0) / span) * plotW;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(x + 0.5, PAD.top);
  ctx.lineTo(x + 0.5, PAD.top + plotH);
  ctx.stroke();
  ctx.setLineDash([]);
}

function drawTrace(
  ctx: CanvasRenderingContext2D,
  trace: Trace,
  view: { t0: number; t1: number },
  plotW: number,
  laneTop: number,
  laneH: number,
  padLeft = PAD.left,
  showSampleDots = false,
  shadeStep = false,
): void {
  const style = trace.style ?? "step";
  if (style === "state") {
    drawStateRibbon(ctx, trace, view, plotW, laneTop, laneH, padLeft);
    return;
  }
  if (style === "flag") {
    drawFlagRibbon(ctx, trace, view, plotW, laneTop, laneH, padLeft);
    return;
  }
  if (style === "heat") {
    drawHeatStrip(ctx, trace, view, plotW, laneTop, laneH, padLeft);
    return;
  }
  drawWaveformTrace(ctx, trace, view, plotW, laneTop, laneH, style, padLeft, showSampleDots, shadeStep);
}

function drawWaveformTrace(
  ctx: CanvasRenderingContext2D,
  trace: Trace,
  view: { t0: number; t1: number },
  plotW: number,
  laneTop: number,
  laneH: number,
  style: "step" | "line" | "area",
  padLeft = PAD.left,
  showSampleDots = false,
  shadeStep = false,
): void {
  const points = trace.points;
  if (points.length === 0) return;
  const span = Math.max(1, view.t1 - view.t0);
  const yOf = (v: number) => yForTrace(v, trace, laneTop, laneH);
  const xOf = (t: number) => padLeft + ((t - view.t0) / span) * plotW;
  const last = points[points.length - 1];
  const tailX = xOf(Math.max(last.t, Math.min(view.t1, trace.endT ?? view.t1)));

  const buildPath = () => {
    ctx.beginPath();
    ctx.moveTo(xOf(points[0].t), yOf(points[0].v));
    if (style === "line") {
      for (let i = 1; i < points.length; i += 1) {
        ctx.lineTo(xOf(points[i].t), yOf(points[i].v));
      }
      ctx.lineTo(tailX, yOf(last.v));
    } else {
      for (let i = 1; i < points.length; i += 1) {
        const prev = points[i - 1];
        const cur = points[i];
        ctx.lineTo(xOf(cur.t), yOf(prev.v));
        ctx.lineTo(xOf(cur.t), yOf(cur.v));
      }
      ctx.lineTo(tailX, yOf(last.v));
    }
  };

  if ((style === "area" || (style === "step" && shadeStep && laneH >= 60)) && !trace.dashed && !trace.muted && !trace.dimmed) {
    const baseVal = trace.min < 0 && trace.max > 0 ? 0 : trace.min;
    const baseY = clamp(yOf(baseVal), laneTop, laneTop + laneH);
    buildPath();
    ctx.lineTo(tailX, baseY);
    ctx.lineTo(xOf(points[0].t), baseY);
    ctx.closePath();
    ctx.save();
    const shade = ctx.createLinearGradient(0, laneTop, 0, laneTop + laneH);
    shade.addColorStop(0, trace.color);
    shade.addColorStop(1, "transparent");
    ctx.fillStyle = shade;
    ctx.globalAlpha *= style === "area" ? 0.42 : 0.16;
    ctx.fill();
    ctx.restore();
  }

  buildPath();
  ctx.save();
  ctx.strokeStyle = trace.color;
  const traceAlpha = trace.muted ? 0.34 : trace.dimmed ? 0.22 : trace.dashed ? 0.8 : 1;
  ctx.globalAlpha = ctx.globalAlpha * traceAlpha;
  ctx.lineWidth = trace.muted ? 1 : trace.focused ? 2 : trace.dashed ? 1.15 : 1.5;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.setLineDash(trace.muted ? [2, 3] : trace.dashed ? [5, 3] : []);
  ctx.stroke();

  // In deep micro-magnifier view, mark individual CAN sample vertices when sparse enough to read cleanly.
  if (showSampleDots && points.length <= 48 && !trace.muted) {
    ctx.setLineDash([]);
    ctx.fillStyle = trace.color;
    for (const pt of points) {
      if (pt.t < view.t0 || pt.t > view.t1) continue;
      ctx.beginPath();
      ctx.arc(xOf(pt.t), yOf(pt.v), 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

interface RibbonSegment {
  t0: number;
  t1: number;
  v: number;
}

function buildSegments(trace: Trace, view: { t0: number; t1: number }, roundKey: boolean): RibbonSegment[] {
  const pts = trace.points;
  if (pts.length === 0) return [];
  const endT = Math.max(pts[pts.length - 1].t, Math.min(view.t1, trace.endT ?? view.t1));
  const segs: RibbonSegment[] = [];
  for (let i = 0; i < pts.length; i += 1) {
    const t0 = Math.max(view.t0, pts[i].t);
    const t1 = Math.min(view.t1, i + 1 < pts.length ? pts[i + 1].t : endT);
    if (t1 <= t0) continue;
    const v = roundKey ? Math.round(pts[i].v) : pts[i].v;
    const prev = segs[segs.length - 1];
    if (prev && prev.v === v && Math.abs(prev.t1 - t0) <= 1) {
      prev.t1 = t1;
    } else {
      segs.push({ t0, t1, v });
    }
  }
  return segs;
}

function stateStyleFor(value: number, label: string | null): { bg: string; border: string; text: string } {
  const norm = label?.trim().toLowerCase() ?? "";
  if (
    value === 0 &&
    (!norm || norm === "off" || norm === "none" || norm === "idle" || norm === "inactive" || norm === "n" || norm === "neutral")
  ) {
    return STATE_NEUTRAL;
  }
  const idx = Math.abs(Math.round(value) * 3 + (value < 0 ? 5 : 0)) % STATE_PALETTE.length;
  return STATE_PALETTE[idx];
}

function drawStateRibbon(
  ctx: CanvasRenderingContext2D,
  trace: Trace,
  view: { t0: number; t1: number },
  plotW: number,
  laneTop: number,
  laneH: number,
  padLeft = PAD.left,
): void {
  const segs = buildSegments(trace, view, true);
  if (segs.length === 0) return;
  const span = Math.max(1, view.t1 - view.t0);
  const xOf = (t: number) => padLeft + ((t - view.t0) / span) * plotW;

  const bandH = Math.min(24, Math.max(12, laneH - 4));
  const bandY = laneTop + (laneH - bandH) / 2;
  const labelMap = new Map<number, string>((trace.labels ?? []).map((l) => [l.value, l.label]));

  ctx.save();
  ctx.globalAlpha = trace.dashed ? 0.65 : 1;
  ctx.font = `600 10px ${SANS}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";

  for (const seg of segs) {
    const x0 = xOf(seg.t0);
    const x1 = xOf(seg.t1);
    const w = x1 - x0;
    if (w <= 0.3) continue;
    const enumLabel = labelMap.get(seg.v) ?? null;
    const pal = stateStyleFor(seg.v, enumLabel);
    const drawW = Math.max(1, w - (w > 3 ? 1 : 0));

    ctx.fillStyle = pal.bg;
    if (drawW >= 6) {
      ctx.beginPath();
      roundRect(ctx, x0, bandY, drawW, bandH, 2);
      ctx.fill();
      ctx.fillStyle = pal.border;
      ctx.fillRect(x0 + 1, bandY, Math.max(1, drawW - 2), 2);
    } else {
      ctx.fillRect(x0, bandY, drawW, bandH);
    }

    if (drawW >= 18) {
      const text = enumLabel ?? String(seg.v);
      const maxChars = Math.floor((drawW - 6) / 6.2);
      if (maxChars >= 1) {
        const shown = text.length <= maxChars ? text : maxChars > 2 ? `${text.slice(0, maxChars - 1)}…` : text.slice(0, maxChars);
        ctx.fillStyle = pal.text;
        ctx.fillText(shown, x0 + drawW / 2, bandY + bandH / 2 + 0.5);
      }
    }
  }
  ctx.restore();
}

function drawFlagRibbon(
  ctx: CanvasRenderingContext2D,
  trace: Trace,
  view: { t0: number; t1: number },
  plotW: number,
  laneTop: number,
  laneH: number,
  padLeft = PAD.left,
): void {
  const segs = buildSegments(trace, view, false);
  if (segs.length === 0) return;
  const span = Math.max(1, view.t1 - view.t0);
  const xOf = (t: number) => padLeft + ((t - view.t0) / span) * plotW;

  const bandH = Math.min(20, Math.max(10, laneH - 6));
  const bandY = laneTop + (laneH - bandH) / 2;
  const lowY = bandY + bandH - 2;

  ctx.save();
  ctx.globalAlpha = trace.dashed ? 0.65 : 1;
  ctx.font = `600 9px ${MONO}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";

  ctx.fillStyle = "rgba(180, 200, 210, 0.12)";
  ctx.fillRect(padLeft, lowY, plotW, 2);

  const labelMap = new Map<number, string>((trace.labels ?? []).map((l) => [l.value, l.label]));
  const onLabel = labelMap.get(1) ?? "ON";

  for (const seg of segs) {
    if (seg.v <= 0.5) continue;
    const x0 = xOf(seg.t0);
    const x1 = xOf(seg.t1);
    const w = Math.max(1.5, x1 - x0);
    ctx.fillStyle = trace.color;
    ctx.beginPath();
    roundRect(ctx, x0, bandY, w, bandH, 2);
    ctx.fill();
    if (w >= 24) {
      ctx.fillStyle = "#0c1014";
      ctx.fillText(onLabel.slice(0, Math.floor((w - 6) / 6)), x0 + w / 2, bandY + bandH / 2 + 0.5);
    }
  }
  ctx.restore();
}

function heatColor(u: number): string {
  const c = clamp(u, 0, 1);
  const stops = [
    [22, 56, 83],
    [42, 183, 202],
    [111, 214, 142],
    [230, 162, 60],
    [255, 90, 69],
  ];
  const scaled = c * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const f = scaled - idx;
  const a = stops[idx];
  const b = stops[idx + 1];
  const r = Math.round(a[0] + (b[0] - a[0]) * f);
  const g = Math.round(a[1] + (b[1] - a[1]) * f);
  const bl = Math.round(a[2] + (b[2] - a[2]) * f);
  return `rgb(${r},${g},${bl})`;
}

function drawHeatStrip(
  ctx: CanvasRenderingContext2D,
  trace: Trace,
  view: { t0: number; t1: number },
  plotW: number,
  laneTop: number,
  laneH: number,
  padLeft = PAD.left,
): void {
  const segs = buildSegments(trace, view, false);
  if (segs.length === 0) return;
  const span = Math.max(1, view.t1 - view.t0);
  const xOf = (t: number) => padLeft + ((t - view.t0) / span) * plotW;
  const range = trace.max - trace.min || 1;
  const bandH = Math.min(20, Math.max(10, laneH - 6));
  const bandY = laneTop + (laneH - bandH) / 2;

  ctx.save();
  ctx.globalAlpha = trace.dashed ? 0.65 : 0.92;
  for (const seg of segs) {
    const x0 = xOf(seg.t0);
    const x1 = xOf(seg.t1);
    const w = Math.max(1, x1 - x0);
    const u = (seg.v - trace.min) / range;
    ctx.fillStyle = heatColor(u);
    ctx.fillRect(x0, bandY, w + 0.5, bandH);
  }
  ctx.restore();
}

export { LIME, ORANGE, SKY };
