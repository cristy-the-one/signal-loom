import { els } from "../dom";
import { severityOf } from "../family";
import { formatCount, formatUs } from "../format";
import { state } from "../state";
import { scrubTo } from "../transport";
import type { LogEvent } from "../types";
import { createVirtualList, type VirtualList } from "../virtual-list";

/** Must match `.event-row { height }` in styles.css. */
const EVENT_ROW_HEIGHT = 24;

let eventVirtual: VirtualList<LogEvent> | null = null;
let currentEvents: readonly LogEvent[] = [];
let lastScrolledIndex = -1;

/** Latest event at or before the playhead. It stays current until the next event. */
function currentEventIndex(events: readonly LogEvent[], playhead: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid].tUs <= playhead) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function buildEventRow(event: LogEvent): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  const severity = severityOf(event.label);
  button.className = `event-row ${severity}`;
  const dot = document.createElement("span");
  dot.className = `event-dot ${severity}`;
  const time = document.createElement("span");
  time.className = "event-t";
  time.textContent = formatUs(event.tUs);
  const label = document.createElement("span");
  label.className = "event-l";
  label.textContent = event.label;
  button.title = `${formatUs(event.tUs)} — ${event.label}`;
  button.append(dot, time, label);
  button.addEventListener("click", () => scrubTo(event.tUs));
  return button;
}

function syncEventRow(el: HTMLElement, event: LogEvent): void {
  const current = currentEventIndex(currentEvents, state.playhead);
  const selected = current >= 0 && event.tUs === currentEvents[current].tUs;
  el.classList.toggle("is-selected", selected);
  if (selected) el.setAttribute("aria-current", "true");
  else el.removeAttribute("aria-current");
}

function virtualList(): VirtualList<LogEvent> {
  eventVirtual ??= createVirtualList<LogEvent>(els.eventList, EVENT_ROW_HEIGHT, buildEventRow, syncEventRow);
  return eventVirtual;
}

/** Marks the event the playhead has reached, and scrolls it into view when it changes. */
export function syncEventSelection(): void {
  if (!eventVirtual || currentEvents.length === 0) return;
  const hit = currentEventIndex(currentEvents, state.playhead);
  if (hit !== -1 && hit !== lastScrolledIndex) {
    lastScrolledIndex = hit;
    const list = els.eventList;
    const top = hit * EVENT_ROW_HEIGHT;
    const bottom = top + EVENT_ROW_HEIGHT;
    const viewTop = list.scrollTop;
    const viewBottom = viewTop + list.clientHeight;
    if (top < viewTop) list.scrollTop = top;
    else if (bottom > viewBottom) list.scrollTop = Math.max(0, bottom - list.clientHeight);
  } else if (hit === -1) {
    lastScrolledIndex = -1;
  }
  eventVirtual.refresh();
}

export function renderEvents(): void {
  const events = state.summary?.events ?? [];
  currentEvents = events;
  lastScrolledIndex = -1;
  const truncated = state.summary?.eventsTruncated ?? false;
  const emptyText = truncated ? "Event list truncated" : "This log has no events.";
  const total = Math.max(state.summary?.eventCount ?? events.length, events.length);
  const footer = truncated ? `Showing ${formatCount(events.length)} of ${formatCount(total)}` : "";
  els.eventCount.textContent = truncated
    ? `${formatCount(events.length)} of ${formatCount(total)}`
    : `${formatCount(events.length)} events`;
  els.eventCount.title = "The highlighted row is the event at the playhead. The list scrolls.";
  virtualList().setItems(events, emptyText, footer);
  syncEventSelection();
}
