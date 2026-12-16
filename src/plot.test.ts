import { describe, expect, it } from "vitest";
import { computeLaneLoupeWindows, formatHover, heldValue, layoutLanes, type PlotLane } from "./plot";

const points = [
  { t: 10, v: 1 },
  { t: 20, v: 2 },
  { t: 30, v: 3 },
];

describe("heldValue", () => {
  it("holds the latest sample at or before t", () => {
    expect(heldValue([], 10)).toBeNull();
    expect(heldValue(points, 9)).toBeNull();
    expect(heldValue(points, 10)).toBe(1);
    expect(heldValue(points, 25)).toBe(2);
    expect(heldValue(points, 100)).toBe(3);
    expect(
      heldValue(
        [
          { t: 10, v: 1 },
          { t: 10, v: 4 },
          { t: 20, v: 2 },
        ],
        10,
      ),
    ).toBe(4);
  });
});

describe("formatHover", () => {
  it("pads the reading and appends a unit when there is one", () => {
    const readout = { decimals: 1, width: 4 };
    expect(formatHover("Speed", 1.2, "km/h", readout)).toBe("Speed   1.2 km/h");
    expect(formatHover("Speed", 1.2, "", readout)).toBe("Speed   1.2");
    expect(formatHover("Speed", null, "km/h", readout)).toBe("Speed     — km/h");
  });

  it("uses the readout, including its negative-zero collapse, and appends enum labels", () => {
    expect(formatHover("N", -0.0001, "", { decimals: 3, width: 6 })).toBe("N   0.000");
    expect(formatHover("Gear", 3, "", { decimals: 0, width: 2 }, "3rd")).toBe("Gear   3 (3rd)");
  });
});

describe("computeLaneLoupeWindows", () => {
  const domain = { t0: 0, t1: 10_000_000 };

  it("produces 4x and 16x nested zoom-in windows centered on the pointer", () => {
    const [lvl1, lvl2] = computeLaneLoupeWindows({ t0: 1_000_000, t1: 2_000_000 }, 1_500_000, domain);
    expect(lvl1.factor).toBe(4);
    expect(lvl1.t1 - lvl1.t0).toBe(250_000);
    expect((lvl1.t0 + lvl1.t1) / 2).toBe(1_500_000);

    expect(lvl2.factor).toBe(16);
    expect(lvl2.t1 - lvl2.t0).toBe(62_500);
    expect(lvl2.t0).toBeGreaterThan(lvl1.t0);
    expect(lvl2.t1).toBeLessThan(lvl1.t1);
  });

  it("still magnifies 2 levels deeper even at normal 1 ms max zoom", () => {
    const [lvl1, lvl2] = computeLaneLoupeWindows({ t0: 500_000, t1: 501_000 }, 500_500, domain);
    expect(lvl1.t1 - lvl1.t0).toBe(250);
    expect(lvl2.t1 - lvl2.t0).toBe(62.5);
    expect(lvl1.factor).toBe(4);
    expect(lvl2.factor).toBe(16);
  });

  it("clamps cleanly to recording start and end boundaries", () => {
    const [lvl1, lvl2] = computeLaneLoupeWindows({ t0: 0, t1: 1_000_000 }, 10_000, domain);
    expect(lvl1.t0).toBe(0);
    expect(lvl1.t1).toBe(250_000);
    expect(lvl2.t0).toBe(0);
    expect(lvl2.t1).toBe(62_500);
  });
});

describe("layoutLanes", () => {
  const lane = (compact: boolean, signals = 1): PlotLane => ({
    title: "",
    traces: Array.from({ length: signals }, (_, i) => ({ name: `s${i}`, color: "#fff", points: [], min: 0, max: 1 })),
    sharedScale: true,
    scaleMin: 0,
    scaleMax: 1,
    compact,
  });
  const bottom = (layout: ReturnType<typeof layoutLanes>) => {
    const last = layout.rects[layout.rects.length - 1];
    return last.top + last.height;
  };

  it("fills the plot exactly and does not scroll when the lanes fit", () => {
    const layout = layoutLanes([lane(false), lane(false), lane(false)], 300);
    expect(layout.maxScroll).toBe(0);
    expect(layout.rects[0].top).toBe(8);
    expect(bottom(layout)).toBeCloseTo(308);
    expect(layout.rects.every((rect) => rect.height === layout.rects[0].height)).toBe(true);
  });

  it("keeps a mixed stack inside the plot, with ribbons on a slim band", () => {
    const layout = layoutLanes([lane(false), lane(true), lane(true)], 400);
    expect(layout.maxScroll).toBe(0);
    expect(layout.rects[1].height).toBe(34);
    expect(layout.rects[2].height).toBe(34);
    expect(bottom(layout)).toBeCloseTo(408);
  });

  it("holds lanes at a readable height and scrolls when there are too many", () => {
    const lanes = [lane(false), ...Array.from({ length: 49 }, () => lane(true))];
    const layout = layoutLanes(lanes, 560);
    expect(layout.rects[0].height).toBe(40);
    expect(layout.rects.slice(1).every((rect) => rect.height === 20)).toBe(true);
    expect(layout.contentH).toBe(40 + 49 * 20 + 49 * 2);
    expect(layout.maxScroll).toBe(layout.contentH - 560);
  });

  it("shifts every lane by the scroll offset and clamps it to the overflow", () => {
    const lanes = Array.from({ length: 40 }, () => lane(true));
    const top = layoutLanes(lanes, 300);
    const mid = layoutLanes(lanes, 300, 100);
    expect(mid.rects[0].top).toBe(top.rects[0].top - 100);
    const end = layoutLanes(lanes, 300, 1e9);
    expect(end.scroll).toBe(top.maxScroll);
    expect(bottom(end)).toBeCloseTo(308);
    expect(layoutLanes(lanes, 300, -50).scroll).toBe(0);
  });

  it("reserves a label row for the title and each signal sharing a lane", () => {
    const lanes = [{ ...lane(false, 4), title: "T1 · V (4)" }, ...Array.from({ length: 30 }, () => lane(false))];
    const layout = layoutLanes(lanes, 300);
    expect(layout.rects[0].height).toBe(5 * 18 + 4);
    expect(layout.rects[1].height).toBe(40);
  });

  it("gives an empty stack no height", () => {
    expect(layoutLanes([], 300)).toEqual({ rects: [], laneGap: 0, contentH: 0, scroll: 0, maxScroll: 0 });
  });
});
