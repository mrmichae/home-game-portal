import { describe, expect, it } from "vitest";
import { advanceSavedStateShortcut, readSavedStatePickerInput, type ShortcutHoldState } from "./saved-state-shortcut";

describe("saved-state picker controls", () => {
  const pad = (axes = [0, 0, 0, 0], pressed: number[] = [], mapping: GamepadMappingType = "standard") => ({
    connected: true,
    mapping,
    axes,
    buttons: Array.from({ length: 17 }, (_, index) => ({
      pressed: pressed.includes(index), touched: false, value: Number(pressed.includes(index)),
    })),
  });

  it("reads movement and confirm from a Joy-Con behind an idle controller", () => {
    expect(readSavedStatePickerInput([pad(), null, pad([0.9, 0])])).toEqual({ confirm: false, direction: 1 });
    expect(readSavedStatePickerInput([pad(), pad(undefined, [0])])).toEqual({ confirm: true, direction: 0 });
  });

  it("reads either standard stick and ignores neutral drift", () => {
    expect(readSavedStatePickerInput([pad([0, 0, -0.8, 0])]).direction).toBe(-1);
    expect(readSavedStatePickerInput([pad([0.2, 0, 0.1, -0.15])]).direction).toBe(0);
    expect(readSavedStatePickerInput([pad([0, 0, 1, 1], [], "")]).direction).toBe(0);
  });

  it("continues to navigate using the D-pad", () => {
    expect(readSavedStatePickerInput([pad(undefined, [12])]).direction).toBe(-1);
    expect(readSavedStatePickerInput([pad(undefined, [15])]).direction).toBe(1);
  });
});

describe("saved-state gameplay shortcut", () => {
  it("requires both shoulder buttons to be held before opening the picker", () => {
    let state: ShortcutHoldState = { pressedAt: null, triggered: false };

    ({ state } = advanceSavedStateShortcut(state, true, 1_000));
    expect(advanceSavedStateShortcut(state, true, 1_699).trigger).toBe(false);
    expect(advanceSavedStateShortcut(state, true, 1_700).trigger).toBe(true);
  });

  it("fires once per hold and rearms only after the buttons are released", () => {
    let state: ShortcutHoldState = { pressedAt: 1_000, triggered: false };
    let result = advanceSavedStateShortcut(state, true, 1_700);
    expect(result.trigger).toBe(true);

    result = advanceSavedStateShortcut(result.state, true, 2_500);
    expect(result.trigger).toBe(false);

    result = advanceSavedStateShortcut(result.state, false, 2_501);
    expect(result.state).toEqual({ pressedAt: null, triggered: false });
  });
});
