import { previewMath } from "../api";
import { els } from "../dom";
import { errText, formatUs, formatValue } from "../format";
import { activeView } from "../model";
import { state } from "../state";
import type { Point } from "../types";

let generation = 0;
let timer = 0;
let running = false;
let pending: (() => Promise<void>) | undefined;

export function clearWave(): void {
  generation++;
  window.clearTimeout(timer);
  pending = undefined;
  els.mathWave.hidden = true;
}

// Keep at most one replay in flight and only the most recent pending draft.
async function runLatest(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (pending) {
      const job = pending;
      pending = undefined;
      await job();
    }
  } finally {
    running = false;
  }
}

export function scheduleWave(expr: string): void {
  if (!state.summary) return;
  const { t0, t1 } = activeView(state.summary);
  const ticket = generation;
  timer = window.setTimeout(() => {
    pending = async () => {
      try {
        const series = await previewMath(expr, t0, t1);
        if (ticket !== generation) return;
        renderWave(series.points, t0, t1);
      } catch (error) {
        if (ticket !== generation) return;
        els.waveRange.textContent = errText(error);
        els.mathWave.querySelector("svg")!.style.display = "none";
        els.mathWave.hidden = false;
      }
    };
    void runLatest();
  }, 280);
}

function renderWave(points: Point[], start: number, end: number): void {
  const svg = els.mathWave.querySelector("svg")!;
  els.mathWave.hidden = false;
  svg.style.display = points.length ? "block" : "none";
  if (!points.length) {
    els.waveRange.textContent = "No samples in the visible window.";
    return;
  }
  let lo = Infinity;
  let hi = -Infinity;
  for (const { v } of points) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  const x = (t: number) => 600 * (t - start) / Math.max(1, end - start);
  const y = (v: number) => hi === lo ? 39 : 71 - 64 * (v - lo) / (hi - lo);
  const first = x(points[0].t);
  let path = `M${first} ${y(points[0].v)}`;
  for (const p of points) path += `H${x(p.t)}V${y(p.v)}`;
  path += "H600";
  const [fill, line] = svg.querySelectorAll("path");
  line.setAttribute("d", path);
  fill.setAttribute("d", path + `V78H${first}Z`);
  const marker = svg.querySelector("line")!;
  marker.setAttribute("x1", String(x(state.playhead)));
  marker.setAttribute("x2", String(x(state.playhead)));
  els.waveRange.textContent = `${formatUs(start)} – ${formatUs(end)}     Min ${formatValue(lo)}    Max ${formatValue(hi)}`;
}
