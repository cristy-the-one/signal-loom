import { els } from "../dom";
import { TRACE_STYLES, TRACE_STYLE_META, buildLaneSpecs, cycleSignalLane, resolveTraceStyle } from "../lanes";
import { colorFor, signalNamed } from "../model";
import { refresh, refreshOverview, setPlotted } from "../query";
import { renderDirty } from "../readout";
import { draw, renderChrome, state } from "../state";
import type { TraceStyle } from "../types";
import { closeColorPicker, openColorPicker } from "./color-picker";

let menuSignal: string | null = null;
let bound = false;

export function closeLaneMenu(): void {
  menuSignal = null;
  els.styleMenu.hidden = true;
}

function bindOnce(): void {
  if (bound) return;
  bound = true;
  document.addEventListener("mousedown", (event) => {
    const target = event.target as Node;
    if (els.styleMenu.hidden || els.styleMenu.contains(target) || els.colorMenu.contains(target)) return;
    closeLaneMenu();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !els.styleMenu.hidden) closeLaneMenu();
  });
}

function commit(): void {
  state.dirty = true;
  renderDirty();
  draw();
}

/** The `T1`, `T2`, ... badge of the track `signalName` sits on in `grouped` mode. */
function groupBadge(signalName: string): string {
  const specs = buildLaneSpecs(state.plotted, "grouped", state.signalLanes, signalNamed, state.signalStyles);
  return specs.find((spec) => spec.signals.includes(signalName))?.badge ?? "";
}

function actionRow(label: string, detail: string, run: () => void): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "style-opt";
  const head = document.createElement("span");
  head.className = "style-opt-name";
  head.textContent = label;
  const desc = document.createElement("span");
  desc.className = "style-opt-desc";
  desc.textContent = detail;
  btn.append(head, desc);
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    run();
  });
  return btn;
}

function render(signalName: string): void {
  const info = signalNamed(signalName);
  const override: TraceStyle = state.signalStyles[signalName] ?? "auto";
  const autoResolved = resolveTraceStyle(info);

  const head = document.createElement("div");
  head.className = "lane-menu-head";
  const swatch = document.createElement("button");
  swatch.type = "button";
  swatch.className = "lane-menu-swatch";
  swatch.style.background = colorFor(signalName);
  swatch.title = `Change color for ${signalName}`;
  swatch.setAttribute("aria-label", `Change color for ${signalName}`);
  swatch.addEventListener("click", (event) => {
    event.stopPropagation();
    openColorPicker(signalName, swatch);
  });
  const name = document.createElement("span");
  name.className = "lane-menu-name";
  name.textContent = signalName;
  name.title = signalName;
  head.append(swatch, name);

  const rows: HTMLElement[] = [head];
  if (state.laneMode === "grouped") {
    const pinned = state.signalLanes[signalName] ?? 0;
    rows.push(
      actionRow(
        pinned > 0 ? `Track group ${pinned} (pinned)` : `Track ${groupBadge(signalName)} (auto)`,
        "Move to the next track group, or back to auto",
        () => {
          state.signalLanes = cycleSignalLane(signalName, state.plotted, state.signalLanes);
          commit();
          render(signalName);
        },
      ),
    );
  }
  rows.push(
    actionRow("Hide signal", "Take it off the plot. Tick it in the Signals list to bring it back.", () => {
      closeLaneMenu();
      closeColorPicker();
      setPlotted(state.plotted.filter((n) => n !== signalName));
      state.dirty = true;
      renderDirty();
      renderChrome();
      draw();
      void refresh();
      void refreshOverview();
    }),
  );
  const divider = document.createElement("div");
  divider.className = "lane-menu-rule";
  rows.push(divider);
  for (const style of TRACE_STYLES) {
    const meta = TRACE_STYLE_META[style];
    const btn = actionRow(
      style === "auto" ? `Auto (${TRACE_STYLE_META[autoResolved].short})` : meta.label,
      meta.desc,
      () => {
        const next = { ...state.signalStyles };
        if (style === "auto") delete next[signalName];
        else next[signalName] = style;
        state.signalStyles = next;
        closeLaneMenu();
        commit();
      },
    );
    if (override === style) btn.classList.add("is-on");
    rows.push(btn);
  }
  els.styleMenu.replaceChildren(...rows);
}

/**
 * Opens a signal's menu at a point in the window: color, track group (in `grouped` mode), hide, and
 * trace style. The lane labels on the plot open it, since the plot no longer carries a separate legend.
 */
export function openLaneMenu(signalName: string, clientX: number, clientY: number): void {
  bindOnce();
  closeColorPicker();
  menuSignal = signalName;
  render(signalName);
  els.styleMenu.hidden = false;
  const menuW = els.styleMenu.offsetWidth || 222;
  const menuH = els.styleMenu.offsetHeight || 320;
  const left = Math.max(8, Math.min(clientX, window.innerWidth - menuW - 8));
  const top = Math.max(8, Math.min(clientY, window.innerHeight - menuH - 8));
  els.styleMenu.style.left = `${Math.round(left)}px`;
  els.styleMenu.style.top = `${Math.round(top)}px`;
}

/** Closes the menu when the signal it belongs to is no longer plotted. */
export function syncLaneMenu(): void {
  if (menuSignal != null && !state.plotted.includes(menuSignal)) {
    closeLaneMenu();
    closeColorPicker();
  }
}
