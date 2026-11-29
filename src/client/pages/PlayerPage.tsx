import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useParams, useSearchParams } from "react-router-dom";
import { SAVED_STATE_LIMIT, type LaunchManifest, type SavedState } from "../../domain/types";
import { api } from "../api";
import { Spinner } from "../components";
import { gameplayChromeVisibility, isDeliberateVerticalSwipe, isDeliberateVerticalWheel, type GesturePoint } from "../gameplay-chrome";
import { EmulatorJsPlaybackAdapter } from "../playback/emulator-js-adapter";
import { advanceSavedStateShortcut, type ShortcutHoldState } from "../playback/saved-state-shortcut";

type PlayerStatus = "preparing" | "loading" | "running" | "error";
type SaveStatus = "idle" | "loaded" | "fresh" | "syncing" | "saved" | "error";

export function PlayerPage(): React.JSX.Element {
  const { gameId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const selectedSavedStateId = searchParams.get("savedState");
  const adapter = useMemo(() => new EmulatorJsPlaybackAdapter(), []);
  const [manifest, setManifest] = useState<LaunchManifest | null>(null);
  const [status, setStatus] = useState<PlayerStatus>("preparing");
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [leaving, setLeaving] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [paused, setPaused] = useState(false);
  const [rewinding, setRewinding] = useState(false);
  const [savingSavedState, setSavingSavedState] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [fullscreenGame, setFullscreenGame] = useState<Element | null>(null);
  const [savedStates, setSavedStates] = useState<SavedState[]>([]);
  const [loadingSavedStates, setLoadingSavedStates] = useState(false);
  const [loadingSavedStateId, setLoadingSavedStateId] = useState<string | null>(null);
  const [pauseMessage, setPauseMessage] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const failed = useRef(false);
  const running = useRef(false);
  const leavingRef = useRef(false);
  const gestureStart = useRef<GesturePoint | null>(null);
  const gestureRevealedChrome = useRef(false);
  const chromeHideTimer = useRef<number | null>(null);
  const picker = useRef<HTMLDivElement>(null);
  const stateActionPending = useRef(false);
  const openingPicker = useRef(false);
  const focusPicker = useRef(true);
  const shortcutHold = useRef<ShortcutHoldState>({ pressedAt: null, triggered: false });

  const clearChromeTimer = () => {
    if (chromeHideTimer.current !== null) window.clearTimeout(chromeHideTimer.current);
    chromeHideTimer.current = null;
  };

  const revealChrome = () => {
    if (status !== "running") return;
    clearChromeTimer();
    setChromeVisible((current) => gameplayChromeVisibility(current, "deliberate-vertical-gesture"));
    chromeHideTimer.current = window.setTimeout(() => {
      setChromeVisible((current) => gameplayChromeVisibility(current, "gameplay-input"));
      chromeHideTimer.current = null;
    }, 4_500);
  };

  const leavePlayer = async () => {
    if (leavingRef.current || stateActionPending.current || openingPicker.current) return;
    leavingRef.current = true;
    setLeaving(true);
    try {
      await adapter.save();
    } catch {
      // Leaving must remain available if capture or server sync fails. The status
      // indicator records the failure, and existing browser persistence remains intact.
    } finally {
      window.location.assign(gameId ? `/games/${gameId}` : "/");
    }
  };

  const pausePlayer = async () => {
    if (status !== "running" || openingPicker.current || leavingRef.current) return;
    openingPicker.current = true;
    try {
      if (!await adapter.pauseForSavedStates()) return;
      clearChromeTimer();
      focusPicker.current = true;
      setOverwrite(false);
      setLoadingSavedStates(true);
      setPaused(true);
      setChromeVisible(true);
      setPauseMessage(null);
    } finally {
      openingPicker.current = false;
    }
  };

  const resumePlayer = () => {
    if (stateActionPending.current) return;
    adapter.resume();
    setPaused(false);
    setPauseMessage(null);
    focusPlayer();
  };

  const captureSavedState = async (replaceId?: string) => {
    if (!manifest || stateActionPending.current || leavingRef.current) return;
    stateActionPending.current = true;
    setSavingSavedState(true);
    setPauseMessage(null);
    try {
      const capture = await adapter.captureSavedState();
      await api.captureSavedState(manifest.savedStateCaptureUrl, capture.state, capture.capturedFrame, capture.thumbnail, replaceId);
      stateActionPending.current = false;
      resumePlayer();
      setSaveNotice(replaceId ? "Saved state overwritten" : "Saved state created");
    } catch (error) {
      focusPicker.current = true;
      setPauseMessage(error instanceof Error ? error.message : "The game could not be saved.");
    } finally {
      stateActionPending.current = false;
      setSavingSavedState(false);
    }
  };

  const loadSavedState = async (savedStateId: string) => {
    if (stateActionPending.current || leavingRef.current) return;
    stateActionPending.current = true;
    setLoadingSavedStateId(savedStateId);
    setPauseMessage(null);
    try {
      const { manifest: selected } = await api.launch(gameId, savedStateId);
      const [checkpoint] = selected.resumePlan.checkpoints;
      if (!checkpoint) throw new Error("That saved state is unavailable.");
      await adapter.loadSavedState(checkpoint);
      setPaused(false);
      setSaveStatus("loaded");
      setSaveNotice("Saved state loaded");
      focusPlayer();
    } catch (error) {
      focusPicker.current = true;
      setPauseMessage(error instanceof Error ? error.message : "The saved state could not be loaded.");
    } finally {
      stateActionPending.current = false;
      setLoadingSavedStateId(null);
    }
  };

  const changeOverwriteMode = (enabled: boolean) => {
    if (stateActionPending.current) return;
    focusPicker.current = true;
    setOverwrite(enabled);
    setPauseMessage(null);
  };

  const focusPlayer = () => document.querySelector<HTMLElement>("#game")?.focus({ preventScroll: true });

  const beginGameplayGesture = (event: React.PointerEvent<HTMLElement>) => {
    if (paused) return;
    focusPlayer();
    if (status === "running" && chromeVisible) {
      clearChromeTimer();
      setChromeVisible((current) => gameplayChromeVisibility(current, "gameplay-input"));
    }
    if (event.pointerType === "touch") {
      gestureStart.current = { x: event.clientX, y: event.clientY };
      gestureRevealedChrome.current = false;
    }
  };

  const continueGameplayGesture = (event: React.PointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch" || !gestureStart.current || gestureRevealedChrome.current) return;
    if (!isDeliberateVerticalSwipe(gestureStart.current, { x: event.clientX, y: event.clientY })) return;
    gestureRevealedChrome.current = true;
    revealChrome();
  };

  const endGameplayGesture = () => {
    gestureStart.current = null;
    gestureRevealedChrome.current = false;
  };

  useEffect(() => {
    let cancelled = false;
    void api
      .launch(gameId, selectedSavedStateId)
      .then(({ manifest: resolved }) => {
        if (!cancelled) setManifest(resolved);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setMessage(error instanceof Error ? error.message : "This game could not be prepared.");
        setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [gameId, selectedSavedStateId]);

  useEffect(() => {
    if (!manifest) return;
    failed.current = false;
    running.current = false;
    return adapter.mount(manifest, {
      onReady: () => { if (!failed.current && !running.current) setStatus("loading"); },
      onRunning: () => { if (!failed.current) { running.current = true; setStatus("running"); } },
      onExit: () => window.location.assign(gameId ? `/games/${gameId}` : "/"),
      onError: (error) => {
        failed.current = true;
        setMessage(error);
        setStatus("error");
      },
      onSaveStatus: setSaveStatus,
    });
  }, [adapter, gameId, manifest]);

  useEffect(() => {
    if (status === "running" && !paused) {
      clearChromeTimer();
      setChromeVisible((current) => gameplayChromeVisibility(current, "game-running"));
    }
    return clearChromeTimer;
  }, [paused, status]);

  useEffect(() => {
    if (!paused || !gameId) return;
    let cancelled = false;
    void api.savedStates(gameId)
      .then(({ savedStates: found }) => { if (!cancelled) setSavedStates(found); })
      .catch((error: unknown) => {
        if (!cancelled) setPauseMessage(error instanceof Error ? error.message : "Saved states could not be loaded.");
      })
      .finally(() => { if (!cancelled) setLoadingSavedStates(false); });
    return () => { cancelled = true; };
  }, [gameId, paused]);

  useEffect(() => {
    const fullscreenChanged = () => {
      const fullscreen = document.fullscreenElement
        ?? (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement;
      setFullscreenGame(fullscreen?.id === "game" ? fullscreen : null);
      focusPicker.current = true;
    };
    document.addEventListener("fullscreenchange", fullscreenChanged);
    document.addEventListener("webkitfullscreenchange", fullscreenChanged);
    fullscreenChanged();
    return () => {
      document.removeEventListener("fullscreenchange", fullscreenChanged);
      document.removeEventListener("webkitfullscreenchange", fullscreenChanged);
    };
  }, []);

  const pickerBusy = leaving || savingSavedState || loadingSavedStateId !== null;

  useEffect(() => {
    if (!paused || !focusPicker.current || pickerBusy) return;
    const target = picker.current?.querySelector<HTMLButtonElement>(overwrite
      ? ".pause-saved-state:not(:disabled)"
      : "[data-picker-default]:not(:disabled)");
    if (target) {
      target.focus();
      focusPicker.current = false;
    }
  }, [fullscreenGame, loadingSavedStates, overwrite, paused, pickerBusy, savedStates.length]);

  useEffect(() => {
    if (!saveNotice) return;
    const timeout = window.setTimeout(() => setSaveNotice(null), 2200);
    return () => window.clearTimeout(timeout);
  }, [saveNotice, paused]);

  useEffect(() => {
    if (status !== "running" || leaving) return;
    let frame = 0;
    let keyboardRewind = false;
    let rewindingNow = false;
    let lastMenuInputAt = 0;
    let confirmWasPressed = true;
    const updateRewind = (held: boolean) => {
      const active = adapter.setRewinding(held);
      if (active !== rewindingNow) {
        rewindingNow = active;
        setRewinding(active);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (paused || event.code !== "KeyR" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || !(event.target instanceof Element) || !event.target.closest("#game")
        || event.target.closest("input, textarea, [contenteditable]")) return;
      event.preventDefault();
      if (!event.repeat) keyboardRewind = true;
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "KeyR") keyboardRewind = false;
    };
    const releaseRewind = () => {
      keyboardRewind = false;
      updateRewind(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", releaseRewind);
    document.addEventListener("visibilitychange", releaseRewind);
    const moveMenuFocus = (direction: -1 | 1) => {
      const targets = Array.from(picker.current?.querySelectorAll<HTMLElement>("[data-controller-target]") ?? [])
        .filter((element) => !element.hasAttribute("disabled") && element.offsetParent !== null);
      if (!targets.length) return;
      const current = targets.indexOf(document.activeElement as HTMLElement);
      targets[current < 0 ? 0 : (current + direction + targets.length) % targets.length]?.focus();
    };
    const poll = () => {
      const gamepads = navigator.getGamepads?.() ?? [];
      const gamepad = gamepads.find(Boolean);
      const now = performance.now();
      const shouldersHeld = gamepads.some((pad) => pad?.buttons[4]?.pressed && pad.buttons[5]?.pressed);
      const result = advanceSavedStateShortcut(shortcutHold.current, shouldersHeld, now);
      shortcutHold.current = result.state;
      if (!paused) {
        if (result.trigger) void pausePlayer();
      } else if (paused) {
        const confirm = Boolean(gamepad?.buttons[0]?.pressed);
        const active = document.activeElement;
        if (confirm && !confirmWasPressed && active instanceof HTMLButtonElement && picker.current?.contains(active)) active.click();
        confirmWasPressed = confirm;
        if (gamepad && !confirm && now - lastMenuInputAt > 230) {
          if (gamepad.buttons[14]?.pressed || gamepad.buttons[12]?.pressed || gamepad.axes[0] < -0.55 || gamepad.axes[1] < -0.55) {
            moveMenuFocus(-1);
            lastMenuInputAt = now;
          } else if (gamepad.buttons[15]?.pressed || gamepad.buttons[13]?.pressed || gamepad.axes[0] > 0.55 || gamepad.axes[1] > 0.55) {
            moveMenuFocus(1);
            lastMenuInputAt = now;
          }
        }
      }
      const triggerHeld = gamepads.some((pad) => pad?.mapping === "standard"
        && (pad.buttons[6]?.pressed || (manifest?.controllerPreset === "joy-con" && pad.buttons[7]?.pressed)));
      updateRewind(!paused && !openingPicker.current && !leavingRef.current
        && !document.hidden && document.hasFocus() && (keyboardRewind || triggerHeld));
      frame = requestAnimationFrame(poll);
    };
    frame = requestAnimationFrame(poll);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", releaseRewind);
      document.removeEventListener("visibilitychange", releaseRewind);
      releaseRewind();
    };
  }, [adapter, leaving, manifest?.controllerPreset, paused, status]);

  const slotsFull = savedStates.length >= SAVED_STATE_LIMIT;
  const pauseOverlay = (
    <div ref={picker} className="pause-overlay" role="dialog" aria-modal="true" aria-labelledby="pause-title">
      <h1 id="pause-title">{overwrite ? "Overwrite a Saved State" : "Saved States"}</h1>
      <p>{overwrite ? "Select the slot to replace with the current moment." : manifest?.gameName}</p>
      {!overwrite && <div className="pause-actions">
        <button type="button" className="stream-button primary" onClick={() => void captureSavedState()} disabled={pickerBusy || loadingSavedStates || slotsFull} data-picker-default={!slotsFull || undefined} data-controller-target>
          {savingSavedState ? "Saving…" : "New Save"}
        </button>
        <button type="button" className="stream-button secondary" onClick={() => changeOverwriteMode(true)} disabled={pickerBusy || loadingSavedStates || !savedStates.length} data-picker-default={slotsFull || undefined} data-controller-target>Overwrite</button>
      </div>}
      <section className="pause-saved-states" aria-label={overwrite ? "Choose a slot to overwrite" : "Choose a saved state to load"}>
        {loadingSavedStates ? <p className="pause-saved-states-status">Loading saved states…</p> : savedStates.length ? (
          <div className="pause-saved-states-row">
            {savedStates.map((savedState) => (
              <button
                type="button"
                className="pause-saved-state"
                key={savedState.id}
                aria-label={`${overwrite ? "Overwrite" : "Load"} ${savedState.label || formatSavedStateDate(savedState.createdAt)}, ${formatSavedStateTime(savedState.createdAt)}`}
                onClick={() => void (overwrite ? captureSavedState(savedState.id) : loadSavedState(savedState.id))}
                disabled={pickerBusy}
                data-controller-target
              >
                <span className="pause-saved-state-thumbnail">
                  {savedState.thumbnailUrl ? <img src={savedState.thumbnailUrl} alt="" /> : <span>No preview</span>}
                </span>
                <strong>{savedState.label || formatSavedStateDate(savedState.createdAt)}</strong>
                <small>{loadingSavedStateId === savedState.id ? "Loading…" : formatSavedStateTime(savedState.createdAt)}</small>
              </button>
            ))}
          </div>
        ) : <p className="pause-saved-states-status">No saved states yet.</p>}
      </section>
      <div className="pause-actions">
        {overwrite ? (
          <button type="button" className="stream-button secondary" onClick={() => changeOverwriteMode(false)} disabled={pickerBusy} data-controller-target>Cancel</button>
        ) : (
          <>
            <button type="button" className="stream-button secondary" onClick={resumePlayer} disabled={pickerBusy} data-controller-target>Resume</button>
            <button type="button" className="stream-button secondary" onClick={() => void leavePlayer()} disabled={pickerBusy} data-controller-target>Return to Game Details</button>
          </>
        )}
      </div>
      {(pauseMessage || (overwrite && savingSavedState)) && <p className="pause-message" role="status">{pauseMessage ?? "Saving…"}</p>}
    </div>
  );

  const playerNotice = !paused && (rewinding && status === "running" ? "Rewinding" : saveNotice);
  const feedback = playerNotice && <span className="player-rewind" role="status">{playerNotice}</span>;

  return (
    <main className={`player-page player-chrome-${chromeVisible ? "visible" : "hidden"}`}>
      {chromeVisible && <header className="player-topbar">
        <button type="button" className="player-back" onClick={() => void leavePlayer()} disabled={pickerBusy}>{leaving ? "Saving…" : "← Leave player"}</button>
        <strong>{manifest?.gameName ?? "Preparing game"}</strong>
        <div className="player-topbar-actions">
          {status === "running" && <button type="button" className="player-pause" onClick={paused ? resumePlayer : pausePlayer} disabled={pickerBusy}>{paused ? "Resume" : "Pause"}</button>}
          <SaveIndicator status={saveStatus} hasExistingSave={Boolean(manifest?.resumePlan.checkpoints.length)} />
        </div>
      </header>}

      <section
        className="player-stage"
        aria-label="Game player. Swipe vertically or press Escape to show player controls."
        onPointerDown={beginGameplayGesture}
        onPointerMove={continueGameplayGesture}
        onPointerUp={endGameplayGesture}
        onPointerCancel={endGameplayGesture}
        onWheel={(event) => { if (isDeliberateVerticalWheel(event.deltaX, event.deltaY)) revealChrome(); }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          if (paused && overwrite) changeOverwriteMode(false);
          else if (paused) resumePlayer();
          else void pausePlayer();
        }}
      >
        <div id="game" />
        {fullscreenGame ? createPortal(feedback, fullscreenGame) : feedback}
        {status !== "running" && (
          <div className={`player-overlay${status === "error" ? " player-error" : ""}`}>
            {status === "error" ? (
              <>
                <span className="error-pixel" aria-hidden="true">!</span>
                <p className="eyebrow">Playback stopped</p>
                <h1>{message}</h1>
                <p>Your library file was not changed.</p>
                <a href={`/games/${gameId}`} className="primary-button" data-controller-target>Back to game</a>
              </>
            ) : (
              <><Spinner /><p className="eyebrow">{status === "preparing" ? "Resolving game" : "Starting player"}</p><h1>Powering on…</h1></>
            )}
          </div>
        )}
        {status === "running" && paused && (fullscreenGame ? createPortal(pauseOverlay, fullscreenGame) : pauseOverlay)}
      </section>
      {chromeVisible && <footer className="player-help">
        <span>Hold <b>L + R</b> for saved states.</span>
        <span>Hold <b>{manifest?.controllerPreset === "joy-con" ? "ZL or ZR" : "ZL / LT"}</b> or keyboard <b>R</b> to rewind.</span>
      </footer>}
    </main>
  );
}

function formatSavedStateDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(value));
}

function formatSavedStateTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

function SaveIndicator({ status, hasExistingSave }: { status: SaveStatus; hasExistingSave: boolean }): React.JSX.Element {
  const labels: Record<SaveStatus, string> = {
    idle: hasExistingSave ? "Saved progress available" : "Save ready",
    loaded: "Saved progress loaded",
    fresh: "Previous checkpoint skipped · started fresh",
    syncing: "Saving to server…",
    saved: "Saved to server",
    error: "Server sync failed · browser fallback unchanged",
  };
  return <span className={`save-indicator save-${status}`}><i />{labels[status]}</span>;
}
