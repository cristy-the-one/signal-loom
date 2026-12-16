import { els } from "./dom";

export interface NoticeAction {
  label: string;
  run: () => void;
}

type Options = { kind?: string; action?: NoticeAction };
type Hint = "loupe" | "split" | "grouped" | "scroll";
const seen = new Set<Hint>();
const hintDeadline = performance.now() + 5 * 60_000;
const timers = new Map<HTMLElement, number>();
let pointerTarget: Node | null = null;

function hide(host: HTMLElement): void {
  window.clearTimeout(timers.get(host));
  timers.delete(host);
  host.hidden = true;
  host.classList.remove("leaving");
  host.replaceChildren();
  delete host.dataset.kind;
}

function schedule(host: HTMLElement, delay: number): void {
  window.clearTimeout(timers.get(host));
  timers.set(host, window.setTimeout(() => {
    if (host.contains(pointerTarget) || host.contains(document.activeElement)) {
      host.classList.remove("leaving");
      schedule(host, 1000);
      return;
    }
    if (host.classList.contains("leaving")) {
      hide(host);
      return;
    }
    host.classList.add("leaving");
    schedule(host, 180);
  }, delay));
}

function show(host: HTMLElement, message: string, duration: number, options?: Options): void {
  hide(host);
  const text = document.createElement("span");
  text.textContent = message;
  host.append(text);
  if (options?.kind) host.dataset.kind = options.kind;
  const action = options?.action;
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", () => {
      hide(host);
      action.run();
    });
    host.append(button);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-close";
  close.setAttribute("aria-label", "Dismiss notification");
  close.textContent = "×";
  close.addEventListener("click", () => hide(host));
  host.append(close);
  host.hidden = false;
  schedule(host, duration);
}

export function clearNotice(): void {
  hide(els.notice);
}

export function setNotice(message: string, options?: Options): void {
  if (!options?.action && els.notice.firstElementChild?.textContent === message) return;
  show(els.notice, message, options?.action ? 10_000 : Math.min(8500, Math.max(3000, message.length * 60)), options);
}

export function clearHint(): void {
  if (els.notice.dataset.kind === "hint") clearNotice();
}

/** One brief introduction per feature, only during the first minutes of this window. */
export function showHint(key: Hint, message: string): void {
  clearHint();
  if (seen.has(key) || performance.now() >= hintDeadline) return;
  if (!els.notice.hidden || !els.warn.hidden || !els.error.hidden) return;
  seen.add(key);
  show(els.notice, message, 4200, { kind: "hint" });
}

// Keep active problems readable on demand without replaying them on every paint.
const issues = { error: "", warn: "" };

export function updateIssue(type: keyof typeof issues, message: string): void {
  if (issues[type] === message) return;
  issues[type] = message;
  if (message) {
    clearHint();
    show(els[type], message, 9000);
  } else {
    hide(els[type]);
  }
  els.issues.hidden = !issues.error && !issues.warn;
  els.issues.classList.toggle("has-error", !!issues.error);
}

export function bindNotifications(): void {
  // Chromium can leave :hover on a reused host after a toast button disappears.
  document.addEventListener("pointermove", (event) => {
    pointerTarget = event.target as Node;
  }, true);
  document.documentElement.addEventListener("pointerleave", () => { pointerTarget = null; });
  els.issues.addEventListener("click", () => {
    clearHint();
    for (const type of ["error", "warn"] as const) {
      if (issues[type]) show(els[type], issues[type], 9000);
    }
  });
}
