export interface ShortcutHoldState {
  pressedAt: number | null;
  triggered: boolean;
}

export interface ShortcutHoldResult {
  state: ShortcutHoldState;
  trigger: boolean;
}

export const savedStateShortcutHoldMs = 700;

type PickerGamepad = Pick<Gamepad, "axes" | "buttons" | "connected" | "mapping">;

export function readSavedStatePickerInput(gamepads: readonly (PickerGamepad | null)[]): {
  confirm: boolean;
  direction: -1 | 0 | 1;
} {
  let direction: -1 | 0 | 1 = 0;
  let confirm = false;
  for (const pad of gamepads) {
    if (!pad?.connected) continue;
    const { axes, buttons, mapping } = pad;
    if (buttons[0]?.pressed) confirm = true;
    if (direction) continue;
    if (buttons[14]?.pressed || buttons[12]?.pressed) {
      direction = -1;
    } else if (buttons[15]?.pressed || buttons[13]?.pressed) {
      direction = 1;
    } else {
      // Some browsers expose split Joy-Cons as separate pads. Either stick
      // on a standard pad can navigate, using the strongest axis past the dead zone.
      const axisCount = Math.min(axes.length, mapping === "standard" ? 4 : 2);
      let strongest = 0;
      for (let index = 0; index < axisCount; index++) {
        if (Math.abs(axes[index]) > Math.abs(strongest)) strongest = axes[index];
      }
      if (strongest < -0.55) direction = -1;
      if (strongest > 0.55) direction = 1;
    }
  }
  return { confirm, direction };
}

export function advanceSavedStateShortcut(
  state: ShortcutHoldState,
  bothShouldersPressed: boolean,
  now: number,
  holdMs = savedStateShortcutHoldMs,
): ShortcutHoldResult {
  if (!bothShouldersPressed) {
    return { state: { pressedAt: null, triggered: false }, trigger: false };
  }
  if (state.pressedAt === null) {
    return { state: { pressedAt: now, triggered: false }, trigger: false };
  }
  if (!state.triggered && now - state.pressedAt >= holdMs) {
    return { state: { ...state, triggered: true }, trigger: true };
  }
  return { state, trigger: false };
}
