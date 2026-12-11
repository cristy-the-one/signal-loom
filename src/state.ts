import { defaultClusterWidgets, type ClusterBindings } from "./gauges";
import type { RailTab } from "./dom";
import type { LaneMode } from "./lanes";
import type {
  Bookmark,
  BusLoad,
  ClusterWidget,
  FrameHit,
  MathChannel,
  Note,
  Point,
  Series,
  Summary,
  ThresholdTrigger,
  TraceStyle,
  ValueRead,
} from "./types";

export interface View {
  t0: number;
  t1: number;
}

interface State {
  summary: Summary | null;
  playhead: number;
  span: number;
  plotted: string[];
  bookmarks: Bookmark[];
  selectedMark: string | null;
  filter: string;
  projectPath: string | null;
  dirty: boolean;
  playing: boolean;
  rate: number;
  busy: number;
  series: Series[];
  /** The stretch of the log `series` covers; traces are not drawn past it. */
  seriesRange: View | null;
  view: View;
  /** Explicit camera center when panned/zoomed independently of the playhead; null tracks playhead. */
  viewCenter: number | null;
  /** Active Shift+drag box-zoom selection on the plot, if any. */
  boxZoom: View | null;
  /** Plotted signal or lane id currently in focus (others stay visible, dimmed). */
  solo: string | null;
  /** Focused lane id (`SignalLaneSpec.id`), if the user focused a whole lane/group. */
  focusedLane: string | null;
  /** Custom user-arranged order of lane ids (`SignalLaneSpec.id`). */
  laneOrder: string[];
  /** Scope track layout: single overlay, split per-signal tracks, or grouped tracks. */
  laneMode: LaneMode;
  /** Vertical scale: the visible window, or each signal's full-log range. */
  yScale: "window" | "log";
  /** Manual signal -> track group number (`1..N`) overrides used in `grouped` mode. */
  signalLanes: Record<string, number>;
  /** Per-signal scope visualization style override (`auto`, `step`, `line`, `area`, `state`, `flag`, `heat`). */
  signalStyles: Record<string, TraceStyle>;
  /** Per-signal custom trace color override (`#rrggbb`). */
  signalColors: Record<string, string>;
  frame: FrameHit | null;
  overview: Point[] | null;
  overviewName: string | null;
  held: ValueRead[];
  bus: BusLoad | null;
  hoverT: number | null;
  hoverX: number;
  hoverY: number;
  /** Index of the lane currently under the mouse pointer, or -1. */
  hoverLane: number;
  /** True when the 2-level lane hover magnifier feature is toggled active. */
  laneLoupe: boolean;
  /** True once the hover dwell delay has elapsed and the lazy lane magnifier is shown. */
  laneLoupeOpen: boolean;
  cursorA: number | null;
  cursorB: number | null;
  cursorText: string;
  math: MathChannel[];
  triggers: ThresholdTrigger[];
  notes: Note[];
  compareOn: boolean;
  comparePath: string | null;
  compareOffsetUs: number;
  /** Legacy cluster bindings kept for backward compatibility. */
  cluster: ClusterBindings;
  /** Ordered customizable cluster gadgets. */
  clusterWidgets: ClusterWidget[];
  /** True once the user edits/reorders/adds/removes gadgets (so saves persist `clusterWidgets`). */
  clusterCustomized: boolean;
  /** True when the left sidebar is collapsed to an edge handle (hover to peek, click to pin). */
  railCollapsed: boolean;
  /** True when the cluster strip is hidden to maximize vertical plot space. */
  clusterHidden: boolean;
  /** True when checksum/CRC/alive-counter housekeeping signals are hidden from the signal rail. */
  hideHousekeeping: boolean;
  tab: RailTab;
}

export const state: State = {
  summary: null,
  playhead: 0,
  span: 1,
  plotted: [],
  bookmarks: [],
  selectedMark: null,
  filter: "",
  projectPath: null,
  dirty: false,
  playing: false,
  rate: 1,
  busy: 0,
  series: [],
  seriesRange: null,
  view: { t0: 0, t1: 1 },
  viewCenter: null,
  boxZoom: null,
  solo: null,
  focusedLane: null,
  laneOrder: [],
  laneMode: "split",
  yScale: "window",
  signalLanes: {},
  signalStyles: {},
  signalColors: {},
  frame: null,
  overview: null,
  overviewName: null,
  held: [],
  bus: null,
  hoverT: null,
  hoverX: 0,
  hoverY: 0,
  hoverLane: -1,
  laneLoupe: false,
  laneLoupeOpen: false,
  cursorA: null,
  cursorB: null,
  cursorText: "",
  math: [],
  triggers: [],
  notes: [],
  compareOn: false,
  comparePath: null,
  compareOffsetUs: 0,
  cluster: {},
  clusterWidgets: defaultClusterWidgets(),
  clusterCustomized: false,
  railCollapsed: false,
  clusterHidden: false,
  hideHousekeeping: false,
  tab: "marks",
};

let dataGeneration = 0;

/** Bumped when the data a plot response belongs to changes: a new summary or a new plotted set. */
export function bumpDataGen(): void {
  dataGeneration += 1;
}

export function dataGen(): number {
  return dataGeneration;
}

/** What the render requests below call; bound once by the composition root so this module imports no views. */
interface Renderers {
  paint(): void;
  chrome(): void;
}

let renderers: Renderers | null = null;
let drawFrame = 0;

export function bindRenderers(next: Renderers): void {
  renderers = next;
}

function bound(): Renderers {
  if (!renderers) throw new Error("renderers are not bound");
  return renderers;
}

/** Paints on the next animation frame; any number of requests before it share one paint. */
export function requestDraw(): void {
  // While playing, tick paints every frame.
  if (drawFrame || (state.playing && state.summary)) return;
  drawFrame = requestAnimationFrame(() => {
    drawFrame = 0;
    draw();
  });
}

/** Paints now, and drops any paint already requested. */
export function draw(): void {
  if (drawFrame) {
    cancelAnimationFrame(drawFrame);
    drawFrame = 0;
  }
  bound().paint();
}

/** Rebuilds the header, warnings and every rail list from the state. */
export function renderChrome(): void {
  bound().chrome();
}
