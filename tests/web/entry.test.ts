// The entry form's own logic (web/ui/entry-state.ts, entry-save.ts, dose.tsx, unsent.tsx): what the slider
// fills, what the button and the toast name, what stays on the device. These were steps of the old click test.
import { beforeEach, describe, expect, it } from "vitest";
import type { DoseOption, DoseView, EntrySaved, Slider } from "../../web/api.ts";
import { firstPart, sliderUnits } from "../../web/ui/dose.tsx";
import { savedMessage } from "../../web/ui/entry-save.ts";
import {
  blank,
  changedDoses,
  type FormState,
  keepFormDraft,
  loadFormDraft,
  type PreviewView,
  settleDose,
  submitLabel,
} from "../../web/ui/entry-state.ts";
import { dropUnsent, keepUnsent, unsentEntries } from "../../web/ui/unsent.tsx";

const DAY = "2026-12-04";

const slider = (over: Partial<Slider> = {}): Slider => ({
  min_units: "2",
  max_units: "8",
  recommended_units: "5",
  normal_units: "5",
  tempo: null,
  corridor_mgdl: [-40, -20, 0, 20, 40],
  expected_mgdl: "120",
  isf_mgdl_per_unit: "40",
  first_percent: null,
  later_at: null,
  later_units: null,
  ...over,
});

const option = (variant: string, units: string, savable = true): DoseOption =>
  ({ variant, units, expected_mgdl: "120", savable }) as DoseOption;

/** A form whose preview for this day and input carries `dose`. */
function withDose(dose: Partial<DoseView>, over: Partial<FormState> = {}, inputKey = "a"): FormState {
  const preview = { day: DAY, mode: "meal", inputKey, loadedAt: 0, dose: { options: [], slider: null, ...dose } };
  return { ...blank("meal"), carbs: "60", preview: preview as unknown as PreviewView, ...over };
}

describe("the dose slider", () => {
  it("starts at the recommendation within its range", () => {
    expect(sliderUnits(slider(), null)).toBe(5);
    expect(sliderUnits(slider(), { units: 12 })).toBe(8);
  });
  it('"0" chooses no insulin', () => {
    expect(sliderUnits(slider(), { zero: true })).toBe(0);
  });
  it("shows an own dose outside its range as typed", () => {
    expect(sliderUnits(slider(), { units: 12, follow: false }, false)).toBe(12);
    expect(sliderUnits(slider(), { units: 12, follow: false })).toBe(8);
  });
  it("gives the first part of a split now, in half units", () => {
    expect(firstPart(slider({ first_percent: 60 }), 5)).toBe(3);
    expect(firstPart(slider({ later_units: "1.5" }), 5)).toBe(3.5);
    expect(firstPart(slider(), 5)).toBeNull();
  });
});

describe("the insulin field follows the dose help", () => {
  it("is filled from the slider", () => {
    expect(settleDose(withDose({ slider: slider() }), DAY).insulin).toBe("5");
  });
  it("holds the part given now for a split", () => {
    expect(settleDose(withDose({ slider: slider({ first_percent: 60 }) }), DAY).insulin).toBe("3");
  });
  it("keeps an own dose", () => {
    const own = withDose(
      { slider: slider() },
      { insulin: "0.5", slider: { units: 0.5, follow: false }, sliderKey: "a" },
    );
    expect(settleDose(own, DAY).insulin).toBe("0.5");
  });
  it("starts at the recommendation again for new input", () => {
    const moved = withDose({ slider: slider() }, { slider: { units: 7 }, sliderKey: "old" });
    const next = settleDose(moved, DAY);
    expect(next.insulin).toBe("5");
    expect(next.sliderKey).toBe("a");
  });
  it("takes a tapped option, and drops one that can no longer be saved", () => {
    const options = [option("normal", "4.5"), option("slow", "6", false)];
    expect(settleDose(withDose({ options }, { doseChoice: "normal" }), DAY).insulin).toBe("4.5");
    expect(settleDose(withDose({ options }, { doseChoice: "slow" }), DAY).doseChoice).toBeNull();
  });
  it("marks options a recalculation changed for the same input", () => {
    const first = changedDoses({ options: [option("normal", "4")] } as unknown as DoseView, "k", null);
    expect(first.changed).toEqual({});
    const again = changedDoses({ options: [option("normal", "4.5")] } as unknown as DoseView, "k", first.seen);
    expect(again.changed).toEqual({ normal: { units: "4", later_units: null } });
    const other = changedDoses({ options: [option("normal", "4.5")] } as unknown as DoseView, "k2", first.seen);
    expect(other.changed).toEqual({});
  });
});

describe("the save button and the toast name what is saved", () => {
  it("names carbs and insulin", () => {
    expect(submitLabel({ ...blank("meal"), carbs: "20", insulin: "1" }, DAY)).toBe("20 g + 1 IE speichern");
    expect(submitLabel(blank("meal"), DAY)).toBe("In Nightscout speichern");
  });
  it("adds today's basal while it is offered and kept", () => {
    const s = withDose({}, { carbs: "20", insulin: "1" });
    (s.preview as PreviewView).basal_units = "17";
    expect(submitLabel(s, DAY)).toBe("20 g + 1 IE + Basal 17 IE speichern");
    expect(submitLabel({ ...s, withBasal: false }, DAY)).toBe("20 g + 1 IE speichern");
  });
  it("names a basal dose and sport", () => {
    expect(submitLabel({ ...blank("basal"), basalUnits: "2.5" }, DAY)).toBe("Basal 2,5 IE speichern");
    expect(submitLabel(blank("exercise"), DAY)).toBe("Sport in Nightscout speichern");
  });
  it("says what was saved", () => {
    expect(savedMessage({ kind: "meal" } as EntrySaved, 20, 1)).toBe("20 g + 1 IE gespeichert");
    expect(savedMessage({ kind: "meal", basal: { units: "17", nightscout_synced: true } } as EntrySaved, 20, 1)).toBe(
      "20 g + 1 IE + Basal 17 IE gespeichert",
    );
  });
});

describe("what stays on the device", () => {
  beforeEach(() => localStorage.clear());

  it("keeps an unfinished meal for its day", () => {
    keepFormDraft(DAY, { ...blank("meal"), carbs: "42" });
    expect(loadFormDraft(DAY)?.carbs).toBe("42");
    expect(loadFormDraft("2026-12-03")).toBeNull();
  });
  it("drops a draft older than six hours", () => {
    keepFormDraft(DAY, { ...blank("meal"), carbs: "42" });
    const stored = Object.keys(localStorage).map(key => [key, JSON.parse(localStorage.getItem(key) ?? "{}")]);
    const [key, draft] = stored[0];
    localStorage.setItem(key, JSON.stringify({ ...draft, saved_at: Date.now() - 7 * 3600_000 }));
    expect(loadFormDraft(DAY)).toBeNull();
  });
  it("forgets the draft once the form holds no meal", () => {
    keepFormDraft(DAY, { ...blank("meal"), carbs: "42" });
    keepFormDraft(DAY, blank("meal"));
    expect(loadFormDraft(DAY)).toBeNull();
  });
  it("lists an unsent entry once per event id until it is sent", () => {
    keepUnsent("/api/entry", { event_id: "e1", at: "t", carbs: "15", insulin: "1.5" });
    keepUnsent("/api/entry", { event_id: "e1", at: "t", carbs: "15", insulin: "2" });
    keepUnsent("/api/basal", { event_id: "e2", at: "t", units: "17" });
    expect(unsentEntries().map(item => [item.payload.event_id, item.payload.insulin ?? item.payload.units])).toEqual([
      ["e1", "2"],
      ["e2", "17"],
    ]);
    dropUnsent("e1");
    expect(unsentEntries().map(item => item.payload.event_id)).toEqual(["e2"]);
  });
});
