import { els } from "./dom";
import { familyColor } from "./family";
import { basename, formatCount, formatHexBytes, formatSpan, timeWithUnit, hexId } from "./format";
import { colorFor } from "./model";
import { clearNotice } from "./status";
import { state } from "./state";

/** The project name and the unsaved marker; the part of the chrome a signal toggle changes. */
export function renderDirty(): void {
  const project = state.projectPath ? basename(state.projectPath) : "Untitled";
  els.projectName.textContent = state.dirty ? `${project} ·` : project;
  els.save.classList.toggle("is-dirty", state.dirty);
  els.save.textContent = state.dirty ? "Unsaved" : "Save";
  if (state.dirty && els.notice.dataset.kind === "save") clearNotice();
}

/** The transport bar: time, span, play state, rate, cursor stats and the frame under the playhead. */
export function renderTransport(): void {
  els.timeReadout.textContent = timeWithUnit(state.playhead, state.span);
  els.spanReadout.textContent = formatSpan(state.span);
  els.spanReadout.title = `Visible window span: ${formatSpan(state.span)} (scroll, W/S, or [ / ] to zoom)`;
  const modes: [HTMLButtonElement, "overlay" | "split" | "grouped"][] = [
    [els.laneModeOverlay, "overlay"],
    [els.laneModeSplit, "split"],
    [els.laneModeGrouped, "grouped"],
  ];
  for (const [btn, mode] of modes) {
    const active = state.laneMode === mode;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-checked", active ? "true" : "false");
  }
  els.laneLoupe.classList.toggle("is-active", state.laneLoupe);
  els.laneLoupe.setAttribute("aria-pressed", state.laneLoupe ? "true" : "false");
  els.laneLoupe.title = state.laneLoupe
    ? "Hover loupe is armed. V opens it on the focused lane at the playhead. Click to disarm."
    : "Hover loupe is off. Click to arm it. V opens it on the focused lane at the playhead.";
  const faultCount = state.summary?.faults.length ?? 0;
  els.faultCount.textContent = faultCount === 1 ? "1 fault" : `${faultCount} faults`;
  els.yScale.textContent = state.yScale === "window" ? "Window" : "Full log";
  els.yScale.classList.toggle("is-active", state.yScale === "log");
  els.yScale.title =
    state.yScale === "window"
      ? "Vertical scale follows the visible window. Click for each signal’s full-log range."
      : "Vertical scale is each signal’s full log. Click to follow the visible window.";
  els.play.textContent = state.playing ? "Pause" : "Play";
  els.play.setAttribute("aria-label", state.playing ? "Pause" : "Play");
  els.rate.textContent = `${state.rate}×`;
  els.rate.classList.toggle("is-active", state.rate !== 1);
  els.cursorRead.textContent = state.cursorText;

  const frame = state.frame;
  if (!frame) {
    els.frameReadout.replaceChildren();
    els.frameReadout.title = "";
    return;
  }

  const ordText = formatCount(frame.ordinal);

  if (frame.messageId != null) {
    const rawId = frame.extended ? `${hexId(frame.messageId)}x` : hexId(frame.messageId);
    const idText = rawId;
    const shortHex = formatHexBytes(frame.dataHex, 64);
    const dlcText = `[${frame.dlc}]`;
    const color =
      frame.values.length > 0
        ? colorFor(frame.values[0].name)
        : familyColor(frame.messageName || rawId, frame.messageName || "", 0);

    // Fixed-width columns come first so the raw hex payload stays rock-steady
    // horizontally; variable-length message name sits at the end.
    const prefix = document.createElement("span");
    prefix.className = "frame-meta";
    prefix.textContent = `f ${ordText} · ${idText} ${dlcText} `;

    const hex = document.createElement("span");
    hex.className = "frame-hex";
    hex.style.color = color;
    hex.textContent = shortHex || "—";

    const nodes: Node[] = [prefix, hex];
    if (frame.messageName) {
      const msg = document.createElement("span");
      msg.className = "frame-msg";
      msg.textContent = ` · ${frame.messageName}`;
      nodes.push(msg);
    }

    els.frameReadout.replaceChildren(...nodes);
    els.frameReadout.title = shortHex
      ? `${rawId}${frame.messageName ? ` ${frame.messageName}` : ""} ${dlcText} ${formatHexBytes(frame.dataHex, 64)}`
      : "";
  } else {
    els.frameReadout.textContent = `f ${ordText} · ${frame.messageName}`;
    els.frameReadout.title = "";
  }
}
