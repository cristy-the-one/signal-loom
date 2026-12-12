import { els } from "./dom";
import { formatBytes, formatCount } from "./format";
import { updateIssue } from "./notifications";
import { renderMath, renderTriggers } from "./panels/deck";
import { renderCompare } from "./panels/drive";
import { renderEvents } from "./panels/events";
import { renderMarks, renderNotes } from "./panels/marks";
import { renderSignals } from "./panels/signals";
import { renderDirty, renderTransport } from "./readout";
import { state } from "./state";

/** Rebuilds the header, import warnings and every rail list from the state. */
export function paintChrome(): void {
  const summary = state.summary;
  renderDirty();
  document.title = summary ? `Signal Loom — ${summary.logLabel}` : "Signal Loom";
  els.actionLog.hidden = !summary;
  els.emptyDeck.hidden = summary != null;
  els.viewportBody.classList.toggle("is-events-hidden", summary == null);
  els.eventStrip.hidden = summary == null;
  els.btnOpen.classList.toggle("primary", !summary);
  els.btnSample.classList.remove("primary");
  if (!summary) {
    updateIssue("warn", "");
    els.logName.textContent = "No log";
    els.logMeta.textContent = "Open a recording to index it";
    els.mapFit.hidden = true;
    els.sigCount.textContent = "0";
    return;
  }
  els.logName.textContent = summary.logLabel;
  const skipped = summary.skippedRecords ? ` · ${formatCount(summary.skippedRecords)} skipped` : "";
  const mapName = summary.mapLabel ?? "no signal map";
  els.logMeta.textContent = `${formatCount(summary.frameCount)} frames · ${formatBytes(summary.bytes)} · ${summary.format}${skipped}`;
  els.logMeta.title = `${formatCount(summary.checkpointCount)} checkpoints`;
  if (summary.mapMatch) {
    els.mapFit.hidden = false;
    els.mapFit.textContent = `${summary.mapMatch.matched}/${summary.mapMatch.total} messages`;
    els.mapFit.title = `${mapName}: ${summary.mapMatch.matched} of ${summary.mapMatch.total} messages in this log`;
  } else {
    els.mapFit.hidden = false;
    els.mapFit.textContent = mapName;
    els.mapFit.title = mapName;
  }
  const warnings = summary.warnings ?? [];
  if (warnings.length || summary.skippedRecords) {
    const head = summary.skippedRecords
      ? `${formatCount(summary.skippedRecords)} records skipped`
      : "Import notes";
    const tail = warnings.slice(0, 3).join(" · ");
    updateIssue("warn", tail ? `${head}. ${tail}` : head);
  } else {
    updateIssue("warn", "");
  }
  els.sigCount.textContent = String(summary.signals.length);
  renderSignals();
  renderMarks();
  renderEvents();
  renderNotes();
  renderMath();
  renderTriggers();
  renderCompare();
  renderTransport();
}
