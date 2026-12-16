import { els } from "./dom";
import { showHint } from "./notifications";
import { PLOT_PAD, plotLaneLayout, setLaneScroll, type PlotLane } from "./plot";
import { requestDraw } from "./state";

let bound = false;
let lanesNow: PlotLane[] = [];
let sizerHeight = "";
let overflowing = false;

function bindOnce(): void {
  if (bound) return;
  bound = true;
  els.laneScroll.style.top = `${PLOT_PAD.top}px`;
  els.laneScroll.style.bottom = `${PLOT_PAD.bottom}px`;
  els.laneScroll.style.width = `${PLOT_PAD.right}px`;
  els.laneScroll.addEventListener(
    "scroll",
    () => {
      setLaneScroll(els.laneScroll.scrollTop);
      requestDraw();
    },
    { passive: true },
  );
}

/**
 * Sizes the slim scrollbar in the plot's right margin to the lane stack and hands its position to the
 * plot. Call before `drawPlot`. The bar shows only while more lanes are plotted than fit.
 */
export function syncLaneScroll(lanes: PlotLane[]): void {
  bindOnce();
  lanesNow = lanes;
  const layout = plotLaneLayout(els.plot, lanes);
  const scrolls = layout.maxScroll > 0;
  els.laneScroll.hidden = !scrolls;
  if (!scrolls) {
    overflowing = false;
    setLaneScroll(0);
    return;
  }
  const height = `${Math.round(layout.contentH * 100) / 100}px`;
  if (height !== sizerHeight) {
    sizerHeight = height;
    els.laneScrollSize.style.height = height;
  }
  setLaneScroll(els.laneScroll.scrollTop);
  if (!overflowing) {
    overflowing = true;
    showHint("scroll", "More tracks than fit. Hold Ctrl and scroll, or use the bar on the right, to see the rest.");
  }
}

/** Scrolls the lane stack by `dy` CSS pixels. Does nothing when every lane already fits. */
export function scrollLanesBy(dy: number): void {
  if (els.laneScroll.hidden) return;
  els.laneScroll.scrollTop += dy;
  setLaneScroll(els.laneScroll.scrollTop);
  requestDraw();
}

/** Scrolls just far enough to bring lane `index` fully into view. */
export function revealLane(index: number): void {
  if (els.laneScroll.hidden) return;
  const layout = plotLaneLayout(els.plot, lanesNow);
  const rect = layout.rects[index];
  if (!rect) return;
  const viewH = els.laneScroll.clientHeight;
  const top = rect.top - PLOT_PAD.top + layout.scroll;
  let next = layout.scroll;
  if (top < next) next = top;
  else if (top + rect.height > next + viewH) next = top + rect.height - viewH;
  if (next === layout.scroll) return;
  els.laneScroll.scrollTop = next;
  setLaneScroll(els.laneScroll.scrollTop);
  requestDraw();
}
