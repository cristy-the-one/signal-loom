import { describe, expect, it } from "vitest";
import { MATH_RECIPES, parseMath, tokenAtCursor } from "./math-eval";
import type { SignalInfo } from "./types";

function sig(name: string, unit = ""): SignalInfo {
  return {
    name,
    unit,
    messageName: "ECM",
    messageId: 0x100,
    min: 0,
    max: 100,
    step: 0.1,
    fromMap: true,
  };
}

describe("parseMath", () => {
  it("evaluates arithmetic, power, comparisons, logic, and functions", () => {
    const vals = new Map([
      ["A", 10],
      ["B", 4],
      ["Speed", 0],
      ["Torque", 120],
    ]);

    const p1 = parseMath("2 ^ 3 ^ 2");
    expect(p1.ok).toBe(true);
    if (p1.ok) expect(p1.evaluate(vals)).toBe(512);

    const p2 = parseMath("if(Speed > 0, Torque / Speed, 0)");
    expect(p2.ok).toBe(true);
    if (p2.ok) {
      expect(p2.deps).toEqual(["Speed", "Torque"]);
      expect(p2.evaluate(vals)).toBe(0);
    }

    const p3 = parseMath("hypot(3, 4) + clamp(A, 0, 8) + avg(A, B) + min(A, B) + max(A, B)");
    expect(p3.ok).toBe(true);
    if (p3.ok) expect(p3.evaluate(vals)).toBe(5 + 8 + 7 + 4 + 10);

    const p4 = parseMath("A > 5 && B <= 4 && !(Speed != 0)");
    expect(p4.ok).toBe(true);
    if (p4.ok) expect(p4.evaluate(vals)).toBe(1);
  });

  it("detects stateful filters and validates parameters", () => {
    const lp = parseMath("lp(EngineRPM, 0.2)");
    expect(lp.ok).toBe(true);
    if (lp.ok) {
      expect(lp.stateful).toBe(true);
      expect(lp.deps).toEqual(["EngineRPM"]);
      expect(lp.evaluate(new Map([["EngineRPM", 2400]]))).toBe(2400);
    }

    const badLp = parseMath("lp(EngineRPM, 1.5)");
    expect(badLp.ok).toBe(false);

    const sma = parseMath("sma(WheelFL, 10)");
    expect(sma.ok).toBe(true);
    if (sma.ok) expect(sma.stateful).toBe(true);

    expect(parseMath("sma(WheelFL, 2.5)").ok).toBe(false);
    expect(parseMath("deriv(VehicleSpeed)").ok).toBe(true);
    expect(parseMath("integ(Power)").ok).toBe(true);
    expect(parseMath("delta(Gear)").ok).toBe(true);
    expect(parseMath("unknownFn(A)").ok).toBe(false);
  });

  it("parses and validates rotary, unwrap, count, held, debounce, hyst, latch, edges, and bit", () => {
    const rot = parseMath("rotary(encoder_clicks_1, encoder_dir_1, encoder_count_1, encoder_sts_1)");
    expect(rot.ok).toBe(true);
    if (rot.ok) {
      expect(rot.stateful).toBe(true);
      expect(rot.deps).toEqual(["encoder_clicks_1", "encoder_dir_1", "encoder_count_1", "encoder_sts_1"]);
      expect(
        rot.evaluate(
          new Map([
            ["encoder_clicks_1", 1],
            ["encoder_dir_1", 1],
            ["encoder_count_1", 3],
            ["encoder_sts_1", 1],
          ]),
        ),
      ).toBe(0);
    }

    const rotCustom = parseMath("rotary(c, d, cnt, s, 1, 0, 0.5, 21)");
    expect(rotCustom.ok).toBe(true);
    if (rotCustom.ok) {
      expect(rotCustom.evaluate(new Map([["c", 0], ["d", 0], ["cnt", 0], ["s", 1]]))).toBe(21);
    }
    expect(parseMath("rotary(c, d, cnt)").ok).toBe(false);
    expect(parseMath("rotary(c, d, cnt, s, 1)").ok).toBe(false);

    expect(parseMath("unwrap(Alive, 16)").ok).toBe(true);
    expect(parseMath("unwrap(Alive, 0)").ok).toBe(false);

    expect(parseMath("count(Btn)").ok).toBe(true);
    expect(parseMath("count(Btn, Rst)").ok).toBe(true);
    expect(parseMath("held(Btn)").ok).toBe(true);
    expect(parseMath("debounce(Btn, 0.05)").ok).toBe(true);
    expect(parseMath("debounce(Btn, -1)").ok).toBe(false);

    const hy = parseMath("hyst(Temp, 40, 60)");
    expect(hy.ok).toBe(true);
    if (hy.ok) {
      expect(hy.stateful).toBe(true);
      expect(hy.evaluate(new Map([["Temp", 65]]))).toBe(1);
      expect(hy.evaluate(new Map([["Temp", 50]]))).toBe(0);
    }
    expect(parseMath("hyst(Temp, 60, 40)").ok).toBe(false);

    const lt = parseMath("latch(SetSig, RstSig)");
    expect(lt.ok).toBe(true);
    if (lt.ok) {
      expect(lt.stateful).toBe(true);
      expect(lt.evaluate(new Map([["SetSig", 1], ["RstSig", 0]]))).toBe(1);
      expect(lt.evaluate(new Map([["SetSig", 1], ["RstSig", 1]]))).toBe(0);
    }

    expect(parseMath("rising(Btn)").ok).toBe(true);
    expect(parseMath("falling(Btn)").ok).toBe(true);

    const b1 = parseMath("bit(Word, 2)");
    expect(b1.ok).toBe(true);
    if (b1.ok) {
      expect(b1.stateful).toBe(false);
      expect(b1.evaluate(new Map([["Word", 0b10110]]))).toBe(1);
    }
    const bf = parseMath("bit(Word, 1, 3)");
    expect(bf.ok).toBe(true);
    if (bf.ok) expect(bf.evaluate(new Map([["Word", 0b10110]]))).toBe(3);
    expect(parseMath("bit(Word, 53)").ok).toBe(false);
    expect(parseMath("bit(Word, 50, 4)").ok).toBe(false);
  });

  it("extracts identifier tokens around cursor for autocomplete", () => {
    expect(tokenAtCursor("abs(Eng", 7)).toEqual({ token: "Eng", start: 4, end: 7 });
    expect(tokenAtCursor("WheelFL - WheelFR", 5)).toEqual({ token: "Wheel", start: 0, end: 7 });
    expect(tokenAtCursor("A + ", 4)).toEqual({ token: "", start: 4, end: 4 });
  });
});

describe("MATH_RECIPES", () => {
  it("builds valid expressions for every recipe", () => {
    const pool = [
      sig("WheelFL", "km/h"),
      sig("WheelFR", "km/h"),
      sig("encoder_count_1"),
      sig("encoder_sts_1"),
    ];
    for (const recipe of MATH_RECIPES) {
      const sigs: Record<string, SignalInfo | undefined> = {};
      recipe.signals.forEach((f, idx) => {
        sigs[f.key] = pool[idx % pool.length];
      });
      const params: Record<string, string> = {};
      for (const p of recipe.params) params[p.key] = p.defaultValue;
      const built = recipe.build(sigs, params);
      expect(built, recipe.id).not.toBeNull();
      const parsed = parseMath(built!.expr);
      expect(parsed.ok, `${recipe.id}: ${built!.expr}`).toBe(true);
    }
  });

  it("auto-detects rotary CW/CCW codes from DBC VAL_ labels and builds concise formulas", () => {
    const rotary = MATH_RECIPES.find((r) => r.id === "rotary")!;
    const clicks = sig("encoder_clicks_1");
    const dir: SignalInfo = {
      ...sig("encoder_dir_1"),
      labels: [
        { value: 0, label: "IDLE" },
        { value: 2, label: "CW" },
        { value: 1, label: "CCW" },
      ],
    };
    const count = sig("encoder_count_1");
    const sts = sig("encoder_sts_1");

    const inferred = rotary.autoParams?.({ clicks, dir, count, sts });
    expect(inferred).toEqual({ cw: "2", ccw: "1" });

    const builtDefault = rotary.build(
      { clicks, dir, count, sts },
      { cw: "1", ccw: "2", stsMode: "!= 0", step: "1", init: "0" },
    );
    expect(builtDefault).toEqual({
      expr: "rotary(encoder_clicks_1, encoder_dir_1, encoder_count_1, encoder_sts_1)",
      name: "encoder_1_pos",
      unit: "clicks",
    });

    const builtCustom = rotary.build(
      { clicks, dir, count, sts },
      { cw: "2", ccw: "1", stsMode: "== 0", step: "0.5", init: "21" },
    );
    expect(builtCustom).toEqual({
      expr: "rotary(encoder_clicks_1, encoder_dir_1, encoder_count_1, encoder_sts_1 == 0, 2, 1, 0.5, 21)",
      name: "encoder_1_pos",
      unit: "",
    });
  });
});
