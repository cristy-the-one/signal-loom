import * as api from "../api";
import { els } from "../dom";
import { clearWave, scheduleWave } from "./math-wave";
import { togglePlay } from "../transport";
import { errText, formatValue } from "../format";
import { MATH_FUNCTIONS, MATH_RECIPES, parseMath, tokenAtCursor, type MathRecipe } from "../math-eval";
import { hasData } from "../model";
import { adoptEdited } from "../project";
import { refresh, refreshOverview, setPlotted } from "../query";
import { draw, renderChrome, state } from "../state";
import { serialDeck, setError, withBusy } from "../status";
import type { MathChannel, SignalInfo, ThresholdTrigger } from "../types";
import { railText, renderRailList } from "./rail-list";

const OPERATORS: Record<string, [string, string, string][]> = {
  arithmetic: [
    ["+", " + ", "Add"], ["−", " - ", "Subtract"], ["×", " * ", "Multiply"],
    ["÷", " / ", "Divide"], ["^", " ^ ", "Power"], ["( )", "(|)", "Group selection"],
  ],
  compare: [
    [">", " > ", "Greater than"], ["<", " < ", "Less than"], ["≥", " >= ", "At least"],
    ["≤", " <= ", "At most"], ["=", " == ", "Equal"], ["≠", " != ", "Not equal"],
  ],
  logic: [
    ["AND", " && ", "Both conditions"], ["OR", " || ", "Either condition"],
    ["If / else", "if(|, 1, 0)", "Choose between two values"],
  ],
};

/** Channel name currently being edited (`null` when creating a new channel). */
let editingOriginalName: string | null = null;
let autoFilledName = "";
let autoFilledUnit = "";
let acItems: { insert: string; label: string; meta: string; cursorBack?: number }[] = [];
let acIndex = 0;
let savedDraft: MathChannel | null = null;
let functionGroup = "filter";
let saving = false;
let hadMath: boolean | undefined;

function detachRecipe(): void {
  if (!els.mathRecipe.value) return;
  els.mathRecipe.value = "";
  renderRecipeControls(null);
}

function showLibrary(functions: boolean): void {
  els.browseFunctions.setAttribute("aria-pressed", String(functions));
  els.browseSignals.setAttribute("aria-pressed", String(!functions));
  els.mathFns.hidden = els.fnHint.hidden = els.fnGroups.hidden = !functions;
  els.mathSigList.hidden = functions;
  els.mathSigFilter.value = "";
  els.mathSigFilter.placeholder = functions ? "Find a function or operation" : "Find a signal, unit or message";
  renderLibrary();
}

function renderLibrary(): void {
  if (els.mathFns.hidden) {
    renderEditorSignals();
    return;
  }
  const q = els.mathSigFilter.value.trim().toLowerCase();
  const exampleSignal = state.plotted.find((name) => !state.math.some((channel) => channel.name === name)) ?? "x";
  const functions = MATH_FUNCTIONS.filter((fn) =>
    q ? `${fn.signature} ${fn.desc}`.toLowerCase().includes(q) : fn.category === functionGroup,
  );
  for (const button of els.fnGroups.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(!q && button.dataset.kind === functionGroup));
  }
  els.mathFns.replaceChildren();
  els.mathFns.scrollTop = 0;
  for (const fn of functions) {
    const button = document.createElement("button");
    button.type = "button";
    const signature = document.createElement("strong");
    signature.textContent = fn.signature;
    const desc = document.createElement("span");
    desc.textContent = fn.desc;
    button.append(signature, desc);
    const example = () => {
      els.fnHint.textContent = fn.snippet.replace("|", exampleSignal).replace(/, (?=[,)])/g, ", x");
    };
    button.addEventListener("mouseenter", example);
    button.addEventListener("focus", example);
    button.addEventListener("click", () => insertAtCaret(fn.snippet));
    els.mathFns.append(button);
  }
  if (!functions.length) els.mathFns.textContent = "No matching functions";
  els.fnHint.textContent = "Select an expression to wrap it in a function.";
}

function physicalSignals(): SignalInfo[] {
  return (state.summary?.signals ?? [])
    .filter((sig) => hasData(sig) && sig.messageName.toLowerCase() !== "math")
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export function renderMath(): void {
  const host = els.mathList;
  const hasMath = state.math.length > 0;
  if (hadMath !== hasMath) els.mathShortcuts.open = !hasMath;
  hadMath = hasMath;
  host.replaceChildren();
  if (state.math.length === 0) {
    const note = document.createElement("p");
    note.className = "empty-note";
    note.textContent = "Your new channels will appear here.";
    host.append(note);
    return;
  }

  for (const channel of state.math) {
    const plotted = state.plotted.includes(channel.name);
    const wrap = document.createElement("div");
    wrap.className = plotted ? "math-card is-plotted" : "math-card";

    const main = document.createElement("button");
    main.type = "button";
    main.className = "math-card-main";
    main.title = plotted ? `${channel.name} is plotted — click to hide` : `Click to plot ${channel.name}`;
    main.addEventListener("click", () => {
      if (state.plotted.includes(channel.name)) {
        setPlotted(state.plotted.filter((n) => n !== channel.name));
      } else {
        setPlotted([...state.plotted, channel.name]);
      }
      state.dirty = true;
      renderChrome();
      draw();
      void refresh();
      void refreshOverview();
    });

    const head = document.createElement("div");
    head.className = "math-card-head";
    const dot = document.createElement("span");
    dot.className = plotted ? "math-dot is-on" : "math-dot";
    const nameEl = document.createElement("span");
    nameEl.className = "math-card-name";
    nameEl.textContent = channel.name;
    head.append(dot, nameEl);
    if (channel.unit) {
      const unitEl = document.createElement("span");
      unitEl.className = "math-card-unit";
      unitEl.textContent = channel.unit;
      head.append(unitEl);
    }

    const exprEl = document.createElement("div");
    exprEl.className = "math-card-expr";
    exprEl.textContent = channel.expr;

    main.append(head, exprEl);

    const actions = document.createElement("div");
    actions.className = "math-card-actions";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "mark-x math-edit-btn";
    editBtn.textContent = "✎";
    editBtn.title = `Edit ${channel.name}`;
    editBtn.setAttribute("aria-label", `Edit ${channel.name}`);
    editBtn.addEventListener("click", () => openMathEditor(channel));

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "mark-x";
    removeBtn.textContent = "×";
    removeBtn.title = `Remove ${channel.name}`;
    removeBtn.setAttribute("aria-label", `Remove ${channel.name}`);
    removeBtn.addEventListener("click", () => void removeMath(channel.name));

    actions.append(editBtn, removeBtn);
    wrap.append(main, actions);
    host.append(wrap);
  }
}

export function renderTriggers(): void {
  paintTimeoutHint();
  renderRailList(els.trigList, state.triggers, "Adds a marker on the timeline when the signal crosses this value.", (trigger) => {
    const label = railText("mark-l", `${trigger.signal} ${trigger.op} ${trigger.value}`);
    label.style.flex = "1";
    label.style.padding = "3px 4px";
    return {
      main: label,
      removeLabel: `Remove ${trigger.signal} ${trigger.op} ${trigger.value}`,
      onRemove: () => void removeTrigger(trigger.id),
    };
  });
}

function insertAtCaret(snippet: string): void {
  const input = els.mathExpr;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  const before = input.value.slice(0, start);
  const after = input.value.slice(end);
  const selected = input.value.slice(start, end);
  const pipe = snippet.includes("||") ? -1 : snippet.indexOf("|");
  const clean = pipe >= 0 ? snippet.replace("|", () => selected) : snippet;
  const prefix = /^[A-Za-z_]/.test(clean) && /[A-Za-z0-9_@)]$/.test(before) ? " " : "";
  input.value = before + prefix + clean + after;
  const caret = start + prefix.length + (pipe >= 0 && !selected ? pipe : clean.length);
  detachRecipe();
  input.focus();
  input.setSelectionRange(caret, caret);
  closeAutocomplete();
  updateEditorPreview();
}

function renderEditorSignals(): void {
  const host = els.mathSigList;
  host.replaceChildren();
  const q = els.mathSigFilter.value.trim().toLowerCase();
  const heldMap = new Map(state.held.map((h) => [h.name, h.value]));
  const signals = physicalSignals();
  const terms = q.split(/\s+/);
  els.mathCount.textContent = String(signals.length);
  host.scrollTop = 0;

  let count = 0;
  for (const sig of signals) {
    const hay = `${sig.name} ${sig.unit} ${sig.messageName}`.toLowerCase();
    if (q && !terms.every((term) => hay.includes(term))) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "math-sig-item";
    btn.title = `Click to insert ${sig.name} into formula`;
    const top = document.createElement("span");
    top.className = "math-sig-top";
    const nameEl = document.createElement("span");
    nameEl.className = "math-sig-name";
    nameEl.textContent = sig.name;
    const valEl = document.createElement("span");
    valEl.className = "math-sig-val";
    const cur = heldMap.get(sig.name);
    valEl.textContent = cur != null ? `${formatValue(cur)}${sig.unit ? ` ${sig.unit}` : ""}` : sig.unit;
    top.append(nameEl, valEl);

    const meta = document.createElement("span");
    meta.className = "math-sig-meta";
    meta.textContent = sig.messageName || "Signal";

    btn.append(top, meta);
    btn.addEventListener("click", () => insertAtCaret(sig.name));
    host.append(btn);
    count += 1;
    if (count >= 120) break;
  }

  if (count === 120 && signals.length > count) {
    const hint = document.createElement("p");
    hint.className = "empty-note";
    hint.textContent = "Showing 120 signals. Refine your search to narrow the list.";
    host.append(hint);
  }
  if (count === 0) {
    const empty = document.createElement("div");
    empty.className = "picker-empty";
    empty.textContent = signals.length === 0 ? "Open a log to pick signals" : "No matching signals";
    host.append(empty);
  }
}

function renderRecipeControls(recipe: MathRecipe | null): void {
  const host = els.mathRecipeFields;
  host.replaceChildren();
  if (!recipe) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const signals = physicalSignals();
  const byName = new Map(signals.map((s) => [s.name, s]));

  const selectedSigs: Record<string, string> = {};
  const paramVals: Record<string, string> = {};
  const paramControls = new Map<string, HTMLInputElement | HTMLSelectElement>();
  const dirtyParams = new Set<string>();

  const currentSigInfos = (): Record<string, SignalInfo | undefined> => {
    const sigInfos: Record<string, SignalInfo | undefined> = {};
    for (const f of recipe.signals) sigInfos[f.key] = byName.get(selectedSigs[f.key]);
    return sigInfos;
  };

  const syncAutoParams = (respectDirty: boolean) => {
    if (!recipe.autoParams) return;
    const inferred = recipe.autoParams(currentSigInfos());
    for (const [key, val] of Object.entries(inferred)) {
      if (respectDirty && dirtyParams.has(key)) continue;
      paramVals[key] = val;
      const ctrl = paramControls.get(key);
      if (ctrl) ctrl.value = val;
    }
  };

  const applyRecipe = () => {
    const built = recipe.build(currentSigInfos(), paramVals);
    if (!built) return;
    els.mathExpr.value = built.expr;
    const curName = els.mathName.value.trim();
    if (!editingOriginalName && (!curName || curName === autoFilledName)) {
      els.mathName.value = built.name.slice(0, 64);
      autoFilledName = els.mathName.value;
    }
    const curUnit = els.mathUnit.value.trim();
    if (!editingOriginalName && (!curUnit || curUnit === autoFilledUnit)) {
      els.mathUnit.value = built.unit.slice(0, 16);
      autoFilledUnit = els.mathUnit.value;
    }
    updateEditorPreview();
  };

  // Pre-seed sensible defaults from plotted signals or first physical signals,
  // honoring optional recipe `match` patterns and preferring signals from the same message.
  const defaultPool = [
    ...state.plotted.filter((n) => byName.has(n)),
    ...signals.map((s) => s.name).filter((n) => !state.plotted.includes(n)),
  ];
  const used = new Set<string>();
  let preferredMessage: string | null = null;

  recipe.signals.forEach((field, idx) => {
    const label = document.createElement("label");
    label.className = "recipe-field";
    const span = document.createElement("span");
    span.textContent = field.label;
    const select = document.createElement("select");
    for (const sig of signals) {
      const opt = document.createElement("option");
      opt.value = sig.name;
      opt.textContent = sig.unit ? `${sig.name} (${sig.unit})` : sig.name;
      select.append(opt);
    }

    let initial = "";
    if (field.match) {
      const re = field.match;
      const sameMsgHit = preferredMessage
        ? defaultPool.find(
            (n) => !used.has(n) && byName.get(n)?.messageName === preferredMessage && re.test(n),
          )
        : undefined;
      const anyHit = sameMsgHit ?? defaultPool.find((n) => !used.has(n) && re.test(n));
      if (anyHit) {
        initial = anyHit;
        if (!preferredMessage) preferredMessage = byName.get(anyHit)?.messageName || null;
      }
    }
    if (!initial && idx === 1 && ["diff", "sum", "avg", "abs_diff", "slip", "hypot"].includes(recipe.id)) {
      const first = byName.get(selectedSigs[recipe.signals[0].key]);
      initial = defaultPool.find((n) => !used.has(n) && byName.get(n)?.unit === first?.unit) ?? "";
    }
    if (!initial) {
      initial = defaultPool.find((n) => !used.has(n)) ?? defaultPool[idx] ?? defaultPool[0] ?? "";
    }
    if (initial) used.add(initial);

    select.value = initial;
    selectedSigs[field.key] = select.value;
    select.addEventListener("change", () => {
      selectedSigs[field.key] = select.value;
      syncAutoParams(true);
      applyRecipe();
    });
    label.append(span, select);
    host.append(label);
  });

  recipe.params.forEach((field) => {
    const label = document.createElement("label");
    label.className = "recipe-field is-param";
    const span = document.createElement("span");
    span.textContent = field.label;
    paramVals[field.key] = field.defaultValue;

    if (field.options) {
      const select = document.createElement("select");
      for (const optVal of field.options) {
        const opt = document.createElement("option");
        opt.value = optVal;
        opt.textContent = optVal;
        select.append(opt);
      }
      select.value = field.defaultValue;
      paramControls.set(field.key, select);
      select.addEventListener("change", () => {
        dirtyParams.add(field.key);
        paramVals[field.key] = select.value;
        applyRecipe();
      });
      label.append(span, select);
    } else {
      const input = document.createElement("input");
      input.type = "number";
      input.step = field.step ?? "any";
      input.value = field.defaultValue;
      paramControls.set(field.key, input);
      input.addEventListener("input", () => {
        dirtyParams.add(field.key);
        paramVals[field.key] = input.value;
        applyRecipe();
      });
      label.append(span, input);
    }
    host.append(label);
  });

  syncAutoParams(false);
  if (signals.length > 0) applyRecipe();
}

function updateEditorPreview(): void {
  clearWave();
  els.mathSubmit.disabled = true;
  const name = els.mathName.value.trim();
  const expr = els.mathExpr.value.trim();
  const statusEl = els.mathPreview;
  if (!expr) {
    statusEl.className = "math-preview";
    statusEl.textContent = "Choose a recipe or insert a signal to preview the result.";
    return;
  }

  const parsed = parseMath(expr);
  if (!parsed.ok) {
    statusEl.className = "math-preview is-err";
    statusEl.textContent = `Syntax: ${parsed.error}`;
    return;
  }

  const physNames = new Set(physicalSignals().map((s) => s.name));
  const mathNames = new Set(state.math.map((m) => m.name));
  const mathRefs = parsed.deps.filter((d) => mathNames.has(d) && !physNames.has(d));
  if (mathRefs.length > 0) {
    statusEl.className = "math-preview is-err";
    statusEl.textContent = `Cannot reference math channel ${mathRefs[0]} — use logged signals only.`;
    return;
  }

  const unknown = parsed.deps.filter((d) => !physNames.has(d));
  if (unknown.length > 0 && state.summary) {
    statusEl.className = "math-preview is-warn";
    statusEl.textContent = `Unknown signal${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`;
    return;
  }

  if (name && (physNames.has(name) || (mathNames.has(name) && name !== editingOriginalName))) {
    statusEl.className = "math-preview is-err";
    statusEl.textContent = "This name is in use. Choose a unique channel name.";
    return;
  }
  const sample = parsed.stateful ? null : parsed.evaluate(new Map(state.held.map((h) => [h.name, h.value])));
  const unit = els.mathUnit.value.trim();
  statusEl.className = "math-preview is-ok";
  const label = document.createElement("strong");
  label.textContent = parsed.stateful ? "Series preview" : sample == null ? "No playhead value" : `At playhead   ${formatValue(sample)} ${unit}`;
  const detail = document.createElement("span");
  detail.textContent = !name ? "Enter a channel name to save" : parsed.deps.join(", ") || "Constant";
  statusEl.replaceChildren(label, detail);
  els.mathSubmit.disabled = saving || !name;
  if (parsed.deps.length) scheduleWave(expr);
}

function closeAutocomplete(): void {
  acItems = [];
  acIndex = 0;
  els.mathAc.hidden = true;
}

function applyAutocomplete(index: number): void {
  const item = acItems[index];
  if (!item) return;
  const input = els.mathExpr;
  const { start, end } = tokenAtCursor(input.value, input.selectionStart ?? input.value.length);
  const before = input.value.slice(0, start);
  const after = input.value.slice(end);
  detachRecipe();
  input.value = before + item.insert + after;
  const caret = start + item.insert.length - (item.cursorBack ?? 0);
  input.focus();
  input.setSelectionRange(caret, caret);
  closeAutocomplete();
  updateEditorPreview();
}

function renderAutocomplete(): void {
  const host = els.mathAc;
  if (acItems.length === 0) {
    host.hidden = true;
    return;
  }
  host.replaceChildren(
    ...acItems.map((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = idx === acIndex ? "ac-item is-active" : "ac-item";
      const lbl = document.createElement("span");
      lbl.className = "ac-name";
      lbl.textContent = item.label;
      const meta = document.createElement("span");
      meta.className = "ac-meta";
      meta.textContent = item.meta;
      btn.append(lbl, meta);
      btn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        applyAutocomplete(idx);
      });
      return btn;
    }),
  );
  host.hidden = false;
  host.children[acIndex]?.scrollIntoView({ block: "nearest" });
}

function updateAutocomplete(forceAll = false): void {
  const input = els.mathExpr;
  const { token } = tokenAtCursor(input.value, input.selectionStart ?? input.value.length);
  const q = token.toLowerCase();
  if (!forceAll && q.length === 0) {
    closeAutocomplete();
    return;
  }
  const items: typeof acItems = [];
  for (const sig of physicalSignals()) {
    if (!q || sig.name.toLowerCase().includes(q)) {
      items.push({
        insert: sig.name,
        label: sig.name,
        meta: [sig.unit, sig.messageName].filter(Boolean).join(" · "),
      });
      if (items.length >= 10) break;
    }
  }
  for (const fn of MATH_FUNCTIONS) {
    if (!q || fn.name.includes(q)) {
      const pipe = fn.snippet.indexOf("|");
      const clean = pipe >= 0 ? fn.snippet.slice(0, pipe) + fn.snippet.slice(pipe + 1) : fn.snippet;
      const cursorBack = pipe >= 0 ? clean.length - pipe : 0;
      items.push({
        insert: clean,
        label: fn.signature,
        meta: fn.desc,
        cursorBack,
      });
      if (items.length >= 16) break;
    }
  }
  // Hide if the only match is an exact match already typed
  if (items.length === 1 && items[0].insert === token) {
    closeAutocomplete();
    return;
  }
  acItems = items;
  acIndex = 0;
  renderAutocomplete();
}

export function openMathEditor(existing?: MathChannel | null, presetRecipeId?: string): void {
  if (state.playing) togglePlay();
  els.mathMain.scrollTop = 0;
  savedDraft = null;
  els.mathRestore.hidden = true;
  editingOriginalName = existing ? existing.name : null;
  autoFilledName = "";
  autoFilledUnit = "";
  els.mathDialogTitle.textContent = existing ? `Edit "${existing.name}"` : "New math channel";
  els.mathSubmit.textContent = existing ? "Save changes" : "Add channel";
  els.mathName.value = existing?.name ?? "";
  els.mathUnit.value = existing?.unit ?? "";
  els.mathExpr.value = existing?.expr ?? "";
  els.mathSigFilter.value = "";
  els.mathRecipe.value = presetRecipeId ?? "";
  closeAutocomplete();

  showLibrary(false);
  const recipe = presetRecipeId ? MATH_RECIPES.find((r) => r.id === presetRecipeId) ?? null : null;
  renderRecipeControls(recipe);
  updateEditorPreview();

  if (!els.mathDialog.open) els.mathDialog.showModal();
  if (existing) els.mathExpr.focus();
  else if (!presetRecipeId) els.mathName.focus();
}

async function saveMathFromEditor(): Promise<void> {
  const name = els.mathName.value.trim();
  const expr = els.mathExpr.value.trim();
  const unit = els.mathUnit.value.trim();
  if (!name || !expr) {
    els.mathPreview.className = "math-preview is-err";
    els.mathPreview.textContent = "A math channel needs both a name and an expression.";
    return;
  }
  if (saving || els.mathSubmit.disabled) return;
  const prevName = editingOriginalName;
  saving = true;
  els.mathSubmit.disabled = true;
  els.mathSubmit.textContent = "Saving...";
  clearWave();
  let saved = false;
  await serialDeck(() =>
    withBusy("Compiling math", async () => {
      let next: MathChannel[];
      if (prevName != null) {
        const idx = state.math.findIndex((c) => c.name === prevName);
        if (idx >= 0) {
          next = state.math.map((c, i) => (i === idx ? { name, unit, expr } : c));
        } else {
          next = [...state.math, { name, unit, expr }];
        }
      } else {
        next = [...state.math, { name, unit, expr }];
      }

      let summary;
      try {
        summary = await api.setMath(next);
      } catch (error) {
        els.mathPreview.className = "math-preview is-err";
        els.mathPreview.textContent = errText(error);
        return;
      }
      state.math = next;

      // Preserve plot state, lane overrides, style overrides, and cluster bindings on rename
      if (prevName != null && prevName !== name) {
        if (state.plotted.includes(prevName)) {
          setPlotted(state.plotted.map((n) => (n === prevName ? name : n)));
        }
        if (state.solo === prevName) state.solo = name;
        if (prevName in state.signalLanes) {
          const lanes = { ...state.signalLanes };
          lanes[name] = lanes[prevName];
          delete lanes[prevName];
          state.signalLanes = lanes;
        }
        if (prevName in state.signalColors) {
          const colors = { ...state.signalColors };
          colors[name] = colors[prevName];
          delete colors[prevName];
          state.signalColors = colors;
        }
        if (prevName in state.signalStyles) {
          const styles = { ...state.signalStyles };
          styles[name] = styles[prevName];
          delete styles[prevName];
          state.signalStyles = styles;
        }
        if (state.clusterWidgets.some((w) => w.signal === prevName)) {
          state.clusterWidgets = state.clusterWidgets.map((w) =>
            w.signal === prevName ? { ...w, signal: name } : w,
          );
        }
      } else if (prevName == null && !state.plotted.includes(name)) {
        setPlotted([...state.plotted, name]);
      }

      adoptEdited(summary);
      saved = true;
    }),
  );

  saving = false;
  els.mathSubmit.disabled = false;
  els.mathSubmit.textContent = prevName ? "Save changes" : "Add channel";
  if (saved) els.mathDialog.close();
}

async function removeMath(name: string): Promise<void> {
  await serialDeck(() =>
    withBusy("Compiling math", async () => {
      const next = state.math.filter((channel) => channel.name !== name);
      const summary = await api.setMath(next);
      state.math = next;
      setPlotted(state.plotted.filter((plotted) => plotted !== name));
      adoptEdited(summary);
    }),
  );
}

async function syncTriggers(change: (current: ThresholdTrigger[]) => ThresholdTrigger[]): Promise<void> {
  await serialDeck(() =>
    withBusy("Arming triggers", async () => {
      const next = change(state.triggers);
      const summary = await api.setTriggers(next);
      state.triggers = next;
      adoptEdited(summary);
    }),
  );
}

function showTriggerError(message: string): void {
  els.trigError.hidden = false;
  els.trigError.textContent = message;
  els.trigSignal.setAttribute("aria-invalid", "true");
  els.trigSignal.focus();
}

function clearTriggerError(): void {
  els.trigError.hidden = true;
  els.trigError.textContent = "";
  els.trigSignal.removeAttribute("aria-invalid");
}

function paintTimeoutHint(): void {
  const factor = Number(els.timeoutFactor.value);
  const shown = Number.isFinite(factor) ? factor : 2.5;
  const ms = Math.round(shown * 100);
  els.timeoutHint.textContent = `Example only: ${shown} × 100 ms is ${ms} ms. A message uses its own cycle time from the map.`;
}

async function addTrigger(): Promise<void> {
  const signal = els.trigSignal.value.trim();
  const op = els.trigOp.value;
  const value = Number(els.trigValue.value);
  if (!signal || !Number.isFinite(value)) {
    showTriggerError("A trigger needs a signal name and a finite threshold.");
    return;
  }
  clearTriggerError();
  const trigger: ThresholdTrigger = { id: `t-${Date.now().toString(36)}`, signal, op, value };
  await syncTriggers((current) => [...current, trigger]);
}

async function removeTrigger(id: string): Promise<void> {
  await syncTriggers((current) => current.filter((item) => item.id !== id));
}

async function applyTimeoutFactor(): Promise<void> {
  const factor = Number(els.timeoutFactor.value);
  const current = state.summary?.timeoutFactor;
  if (!state.summary || factor === current) return;
  if (!Number.isFinite(factor) || factor < 1 || factor > 100) {
    setError("The timeout must be between 1 and 100 cycle times.", "action");
    els.timeoutFactor.value = String(current);
    return;
  }
  await serialDeck(async () => {
    await withBusy("Re-indexing timeouts", async () => {
      adoptEdited(await api.setTimeoutFactor(factor));
    });
    // A refused value leaves the field showing the factor in effect.
    els.timeoutFactor.value = String(state.summary?.timeoutFactor ?? current);
  });
}

function initMathStudioControls(): void {
  // Populate recipes dropdown
  const blankOpt = document.createElement("option");
  blankOpt.value = "";
  blankOpt.textContent = "Custom formula";
  els.mathRecipe.replaceChildren(
    blankOpt,
    ...MATH_RECIPES.map((r) => {
      const opt = document.createElement("option");
      opt.value = r.id;
      opt.textContent = `${r.label} — ${r.desc}`;
      return opt;
    }),
  );

  const renderOperators = () => {
    els.mathOps.replaceChildren(...OPERATORS[els.operatorKind.value].map(([label, insert, title]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.title = title;
      button.textContent = label;
      button.addEventListener("click", () => insertAtCaret(insert));
      return button;
    }));
  };
  els.operatorKind.addEventListener("change", renderOperators);
  renderOperators();

  els.browseFunctions.addEventListener("click", () => showLibrary(true));
  els.browseSignals.addEventListener("click", () => showLibrary(false));
  for (const button of els.fnGroups.querySelectorAll("button")) {
    button.addEventListener("click", () => {
      functionGroup = button.dataset.kind ?? "filter";
      els.mathSigFilter.value = "";
      renderLibrary();
    });
  }
}

export function bindDeck(): void {
  initMathStudioControls();

  els.btnMathNew.addEventListener("click", () => openMathEditor(null));
  els.mathQuickDiff.addEventListener("click", () => openMathEditor(null, "diff"));
  els.mathQuickLp.addEventListener("click", () => openMathEditor(null, "lp"));
  els.mathQuickDeriv.addEventListener("click", () => openMathEditor(null, "deriv"));
  els.mathQuickScale.addEventListener("click", () => openMathEditor(null, "scale"));

  els.mathClose.addEventListener("click", () => els.mathDialog.close());
  els.mathCancel.addEventListener("click", () => els.mathDialog.close());

  els.mathDialog.addEventListener("close", clearWave);
  els.mathRestore.addEventListener("click", () => {
    if (!savedDraft) return;
    detachRecipe();
    els.mathName.value = savedDraft.name;
    els.mathExpr.value = savedDraft.expr;
    els.mathUnit.value = savedDraft.unit;
    savedDraft = null;
    els.mathRestore.hidden = true;
    updateEditorPreview();
  });
  els.mathRecipe.addEventListener("change", () => {
    if (els.mathRecipe.value && !savedDraft && els.mathExpr.value) {
      savedDraft = { name: els.mathName.value, expr: els.mathExpr.value, unit: els.mathUnit.value };
      els.mathRestore.hidden = false;
    }
    const recipe = MATH_RECIPES.find((r) => r.id === els.mathRecipe.value) ?? null;
    renderRecipeControls(recipe);
  });

  els.mathSigFilter.addEventListener("input", renderLibrary);
  els.mathSigFilter.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const host = els.mathFns.hidden ? els.mathSigList : els.mathFns;
    host.querySelector("button")?.click();
  });
  els.mathName.addEventListener("input", updateEditorPreview);
  els.mathUnit.addEventListener("input", () => updateEditorPreview());
  els.mathExpr.addEventListener("input", () => {
    detachRecipe();
    updateEditorPreview();
    updateAutocomplete(false);
  });
  els.mathExpr.addEventListener("blur", () => {
    window.setTimeout(closeAutocomplete, 120);
  });
  els.mathExpr.addEventListener("keydown", (event) => {
    if (event.ctrlKey && event.code === "Space") {
      event.preventDefault();
      updateAutocomplete(true);
      return;
    }
    if (!els.mathAc.hidden && acItems.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        acIndex = (acIndex + 1) % acItems.length;
        renderAutocomplete();
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        acIndex = (acIndex - 1 + acItems.length) % acItems.length;
        renderAutocomplete();
        return;
      }
      if (event.key === "Tab" || event.key === "Enter") {
        event.preventDefault();
        applyAutocomplete(acIndex);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeAutocomplete();
        return;
      }
    }
  });

  els.mathDialog.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (!els.mathSubmit.disabled) els.mathForm.requestSubmit();
    }
  }, true);
  els.mathForm.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") event.stopPropagation();
  });
  els.mathForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveMathFromEditor();
  });
  els.trigForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void addTrigger();
  });
  els.trigSignal.addEventListener("input", () => clearTriggerError());
  els.timeoutFactor.addEventListener("input", () => paintTimeoutHint());
  els.timeoutFactor.addEventListener("change", () => void applyTimeoutFactor());
  paintTimeoutHint();
}
