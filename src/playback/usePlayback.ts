import { createAudioPlayer, type AudioPlayer } from "expo-audio";
import { useCallback, useEffect, useRef, useState } from "react";
import { cancelCountIn, playClick, scheduleCountIn } from "../audio/piano";
import { playPianoNote } from "../hooks/usePianoSound";
import { isPreviewLocked } from "../lib/preview-limit";
import { nextEventTime, soundingNotes, waitingNotes, type Hand, type TimedNote } from "../lib/notes";
import { waitStartTime } from "../lib/wait-hands";
import { diagnosticText, recordDiagnostic } from "../lib/diagnostics";
import { backingPlaybackRate, countIn, tempoRatio } from "../lib/tempo";

export type BackingTrack = { uri: string; bpm: number | null };

type Snap = {
  scoreTime: number;
  playing: boolean;
  arming: boolean;
  countdown: number | null;
  active: number[];
  waiting: number[];
  success: number[];
  wrong: number[];
  ended: boolean;
  correctHits: number;
};

function quietly(label: string, action: () => void | Promise<unknown>) {
  try {
    const result = action();
    if (result && typeof (result as Promise<unknown>).then === "function") {
      void (result as Promise<unknown>).catch((error) => {
        recordDiagnostic("audio", `${label} ${diagnosticText(error)}`);
      });
    }
  } catch (error) {
    recordDiagnostic("audio", `${label} ${diagnosticText(error)}`);
  }
}

const empty: Snap = {
  scoreTime: 0,
  playing: false,
  arming: false,
  countdown: null,
  active: [],
  waiting: [],
  success: [],
  wrong: [],
  ended: false,
  correctHits: 0,
};

/** Silence after Play, so the audio graph is awake before the first knock. */
const COUNT_IN_LEAD_SECONDS = 0.45;
const NO_HANDS: Hand[] = [];

export function usePlayback({
  notes,
  waitNotes,
  waitHidden = NO_HANDS,
  pieceBpm,
  duration,
  timeSignature,
  backing,
  playMode,
  waitMode,
  selectedBpm,
  gated,
  onPaywall,
}: {
  notes: TimedNote[];
  /** What wait to play asks for: `notes` without the hidden hands. Defaults to `notes`. */
  waitNotes?: TimedNote[];
  /** Hands switched off in the panel. */
  waitHidden?: Hand[];
  pieceBpm: number;
  duration: number;
  timeSignature: string | null;
  backing: BackingTrack | null;
  playMode: boolean;
  waitMode: boolean;
  selectedBpm: number;
  gated: boolean;
  onPaywall: () => void;
}) {
  const [snap, setSnap] = useState<Snap>(empty);
  const snapRef = useRef(snap);
  snapRef.current = snap;
  const notesRef = useRef(notes);
  const live = useRef({
    pieceBpm,
    duration,
    backing,
    playMode,
    waitMode,
    selectedBpm,
    gated,
  });
  live.current = { pieceBpm, duration, backing, playMode, waitMode, selectedBpm, gated };
  const waitRef = useRef<TimedNote[]>(waitNotes ?? notes);
  waitRef.current = waitNotes ?? notes;
  const waitHiddenRef = useRef(waitHidden);
  waitHiddenRef.current = waitHidden;
  const onPaywallRef = useRef(onPaywall);
  onPaywallRef.current = onPaywall;
  const playingRef = useRef(false);
  const scoreRef = useRef(0);
  const lastWall = useRef(0);
  const lastNudge = useRef(0);
  const lastPublish = useRef(0);
  const paywallLatch = useRef(false);
  const advanceLock = useRef(0);
  const playerRef = useRef<AudioPlayer | null>(null);
  const timers = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const frame = useRef(0);
  const correctRef = useRef(0);
  const epoch = useRef(0);
  // Wait to play with one hand shown starts on that hand's first note. `parked` is where
  // that start was last placed, so a later change of hands can move it again.
  const parked = useRef<number | null>(null);
  const startOf = useCallback(
    (t: number) => waitStartTime(t, waitRef.current, { waitMode: live.current.waitMode, hidden: waitHiddenRef.current }),
    [],
  );

  const player = useCallback(() => {
    if (playerRef.current) return playerRef.current;
    try {
      playerRef.current = createAudioPlayer(null, { keepAudioSessionActive: true });
      playerRef.current.shouldCorrectPitch = true;
    } catch (error) {
      recordDiagnostic("audio", `createAudioPlayer backing ${diagnosticText(error)}`);
      return null;
    }
    return playerRef.current;
  }, []);

  const publish = useCallback((patch: Partial<Snap>, force = false) => {
    const next = { ...snapRef.current, ...patch, scoreTime: scoreRef.current };
    snapRef.current = next;
    const now = Date.now();
    if (!force && now - lastPublish.current < 70) return;
    lastPublish.current = now;
    setSnap(next);
  }, []);

  const pauseBacking = useCallback(() => {
    const audio = playerRef.current;
    if (!audio) return;
    quietly("pause", () => audio.pause());
  }, []);

  const syncBacking = useCallback(
    (seconds: number, resume: boolean) => {
      const track = live.current.backing;
      const audio = playerRef.current;
      if (!track || !audio) return;
      const trackBpm = track.bpm || live.current.pieceBpm || 1;
      const fileTime = seconds * (live.current.pieceBpm / trackBpm);
      quietly("playbackRate", () => {
        audio.playbackRate = backingPlaybackRate(live.current.selectedBpm, track.bpm);
      });
      void audio.seekTo(Math.max(0, fileTime)).catch((error) => {
        recordDiagnostic("audio", `seekTo ${diagnosticText(error)}`);
      });
      if (resume && !live.current.waitMode) quietly("play", () => audio.play());
    },
    [],
  );

  const stop = useCallback(() => {
    epoch.current += 1;
    playingRef.current = false;
    for (const id of timers.current) clearTimeout(id);
    timers.current = [];
    cancelCountIn();
    pauseBacking();
    publish({ playing: false, arming: false, countdown: null, active: [], waiting: [] }, true);
  }, [pauseBacking, publish]);

  const arm = useCallback(
    (requested: number) => {
      const seconds = startOf(requested);
      parked.current = seconds > requested + 0.001 ? seconds : null;
      scoreRef.current = seconds;
      lastWall.current = performance.now();
      playingRef.current = true;
      const waiting = live.current.waitMode ? waitingNotes(waitRef.current, seconds) : [];
      recordDiagnostic("play", `audio start t=${seconds.toFixed(2)} backing=${live.current.backing ? "yes" : "no"}`);
      const track = live.current.backing;
      if (track && waiting.length === 0) {
        const audio = player();
        if (audio) {
          quietly("playbackRate", () => {
            audio.playbackRate = backingPlaybackRate(live.current.selectedBpm, track.bpm);
          });
          syncBacking(seconds, true);
        }
      }
      publish(
        {
          playing: true,
          arming: false,
          countdown: null,
          ended: false,
          waiting,
          active: soundingNotes(notesRef.current, seconds),
        },
        true,
      );
    },
    [player, publish, startOf, syncBacking],
  );

  const seek = useCallback(
    (seconds: number, resume = playingRef.current) => {
      const locked = !live.current.waitMode && isPreviewLocked(live.current.gated, seconds);
      const limit = locked ? Math.min(live.current.duration, 20) : live.current.duration;
      let next = Math.max(0, Math.min(limit || seconds, seconds));
      if (locked) {
        next = Math.min(next, 20);
        paywallLatch.current = true;
        onPaywallRef.current();
      }
      if (!isPreviewLocked(live.current.gated, next)) paywallLatch.current = false;
      const landed = startOf(next);
      parked.current = landed > next + 0.001 ? landed : null;
      next = landed;
      scoreRef.current = next;
      syncBacking(next, resume && !live.current.waitMode);
      const waiting = live.current.waitMode && resume ? waitingNotes(waitRef.current, next) : [];
      publish(
        {
          playing: resume,
          waiting,
          active: soundingNotes(notesRef.current, next),
          ended: live.current.duration > 0 && next >= live.current.duration - 0.05,
        },
        true,
      );
    },
    [publish, startOf, syncBacking],
  );

  const begin = useCallback(
    (fromStart: boolean) => {
      epoch.current += 1;
      const generation = epoch.current;
      for (const id of timers.current) clearTimeout(id);
      timers.current = [];
      cancelCountIn();
      if (fromStart) correctRef.current = 0;
      if (!fromStart) {
        recordDiagnostic("play", `resume t=${scoreRef.current.toFixed(2)}`);
        arm(scoreRef.current);
        return;
      }
      const [clicks, quarters] = countIn(timeSignature);
      const gap = ((60 / Math.max(1, live.current.selectedBpm)) * quarters) * 1000;
      recordDiagnostic("play", `count-in clicks=${clicks} lead=${COUNT_IN_LEAD_SECONDS}`);
      playingRef.current = false;
      publish({ arming: true, playing: false, countdown: null }, true);
      const loose = () => {
        if (epoch.current !== generation) return;
        let left = clicks;
        const started = performance.now();
        const tick = () => {
          if (epoch.current !== generation) return;
          if (left <= 0) {
            arm(0);
            return;
          }
          publish({ countdown: left, arming: false, playing: false }, true);
          void playClick(left === clicks);
          left -= 1;
          const at = started + (clicks - left) * gap - performance.now();
          timers.current.push(setTimeout(tick, Math.max(0, at)));
        };
        tick();
      };
      void (async () => {
        try {
          const plan = await scheduleCountIn(clicks, gap / 1000, COUNT_IN_LEAD_SECONDS);
          if (epoch.current !== generation) {
            cancelCountIn();
            return;
          }
          const leadMs = (plan.firstAudio - plan.audioNow) * 1000;
          for (let i = 0; i < clicks; i++) {
            const at = plan.wallNow + leadMs + i * gap - performance.now();
            timers.current.push(setTimeout(() => {
              if (epoch.current !== generation) return;
              publish({ countdown: clicks - i, arming: false, playing: false }, true);
            }, Math.max(0, at)));
          }
          const armAt = plan.wallNow + leadMs + clicks * gap - performance.now();
          timers.current.push(setTimeout(() => {
            if (epoch.current !== generation) return;
            arm(0);
          }, Math.max(0, armAt)));
        } catch (error) {
          recordDiagnostic("play", `count-in schedule ${diagnosticText(error)}`);
          if (epoch.current !== generation) return;
          timers.current.push(setTimeout(loose, COUNT_IN_LEAD_SECONDS * 1000));
        }
      })();
    },
    [arm, publish, timeSignature],
  );

  const toggle = useCallback(() => {
    if (playingRef.current || snapRef.current.countdown != null || snapRef.current.arming) {
      stop();
      return;
    }
    if (!live.current.waitMode && isPreviewLocked(live.current.gated, scoreRef.current)) {
      onPaywallRef.current();
      return;
    }
    begin(scoreRef.current < 0.05 || Math.abs(scoreRef.current - startOf(0)) < 0.001);
  }, [begin, startOf, stop]);

  const onNote = useCallback(
    (midi: number, source: "key" | "midi" | "mic") => {
      if (source !== "mic") playPianoNote(midi, source === "midi" ? 0.95 : 0.8);
      const now = Date.now();
      if (!playingRef.current) {
        publish({ success: [], wrong: [] }, true);
        return;
      }
      // Play mode: a correctly pressed note turns green; hits are tallied for the end card.
      if (!live.current.waitMode) {
        const sounding = soundingNotes(notesRef.current, scoreRef.current);
        if (!sounding.includes(midi)) {
          publish({ success: [], wrong: [] }, true);
          return;
        }
        correctRef.current += 1;
        publish({ success: [midi], wrong: [], correctHits: correctRef.current }, true);
        timers.current.push(setTimeout(() => publish({ success: [] }, true), 420));
        return;
      }
      const expected = waitingNotes(waitRef.current, scoreRef.current);
      if (!expected.includes(midi)) {
        publish({ wrong: [midi], success: [] }, true);
        timers.current.push(setTimeout(() => publish({ wrong: [] }, true), 360));
        return;
      }
      if (now - advanceLock.current < 280) return;
      advanceLock.current = now;
      const next = nextEventTime(waitRef.current, scoreRef.current, live.current.duration);
      correctRef.current += 1;
      publish({ success: [midi], wrong: [], correctHits: correctRef.current }, true);
      timers.current.push(setTimeout(() => publish({ success: [] }, true), 420));
      if (next >= live.current.duration - 0.05) {
        scoreRef.current = live.current.duration;
        stop();
        publish({ ended: true }, true);
        return;
      }
      seek(next, true);
    },
    [publish, seek, stop],
  );

  useEffect(() => {
    notesRef.current = notes;
  }, [notes]);

  // Stopped at the start: wait to play parks on the shown hand's first note. Changing the
  // hands, the mode or the score moves it again; away from the start nothing moves.
  useEffect(() => {
    if (playingRef.current || snapRef.current.arming || snapRef.current.countdown != null) return;
    const here = scoreRef.current;
    const atStart = here <= 0.001 || (parked.current != null && Math.abs(here - parked.current) < 0.001);
    if (!atStart) return;
    const target = startOf(0);
    parked.current = target > 0.001 ? target : null;
    if (Math.abs(target - here) < 0.001) return;
    scoreRef.current = target;
    publish({ waiting: [], active: [], ended: false }, true);
  }, [waitMode, waitNotes, waitHidden, notes, startOf, publish]);

  useEffect(() => {
    const audio = player();
    if (!audio) return;
    if (!backing) {
      quietly("pause", () => audio.pause());
      return;
    }
    quietly("replace", () => {
      audio.replace(backing.uri);
      audio.shouldCorrectPitch = true;
      audio.playbackRate = backingPlaybackRate(selectedBpm, backing.bpm);
    });
    if (playingRef.current && !live.current.waitMode) {
      syncBacking(scoreRef.current, true);
    }
  }, [backing?.uri, player, syncBacking]);

  useEffect(() => {
    const audio = playerRef.current;
    if (audio && backing) quietly("playbackRate", () => {
      audio.playbackRate = backingPlaybackRate(selectedBpm, backing.bpm);
    });
  }, [selectedBpm, backing]);

  useEffect(() => {
    let alive = true;
    const loop = () => {
      if (!alive) return;
      frame.current = requestAnimationFrame(loop);
      if (!playingRef.current) return;
      const state = live.current;
      const now = performance.now();
      const dt = Math.min(0.1, (now - lastWall.current) / 1000);
      lastWall.current = now;
      const list = notesRef.current;
      if (state.waitMode) {
        const waiting = waitingNotes(waitRef.current, scoreRef.current);
        if (waiting.length) {
          pauseBacking();
          publish({ waiting, active: waiting, playing: true });
          return;
        }
      }
      scoreRef.current += dt * tempoRatio(state.pieceBpm, state.selectedBpm);
      if (!state.waitMode && isPreviewLocked(state.gated, scoreRef.current)) {
        scoreRef.current = 20;
        if (!paywallLatch.current) {
          paywallLatch.current = true;
          onPaywallRef.current();
        }
        stop();
        return;
      }
      // Play mode follows the MP3 backing track only. Sample notes stay on key taps and wait-to-play.
      if (state.duration > 0 && scoreRef.current >= state.duration - 0.04) {
        scoreRef.current = state.duration;
        stop();
        publish({ ended: true }, true);
        return;
      }
      const audio = playerRef.current;
      if (state.backing && audio && now - lastNudge.current > 1500) {
        lastNudge.current = now;
        quietly("nudge", () => {
          if (!audio.isLoaded) return;
          const trackBpm = state.backing?.bpm || state.pieceBpm || 1;
          const expected = scoreRef.current * (state.pieceBpm / trackBpm);
          if (Math.abs(audio.currentTime - expected) > 0.45) {
            void audio.seekTo(Math.max(0, expected)).catch((error) => {
              recordDiagnostic("audio", `seekTo ${diagnosticText(error)}`);
            });
          }
          if (!audio.playing) audio.play();
        });
      }
      publish({
        playing: true,
        waiting: [],
        active: soundingNotes(list, scoreRef.current),
        ended: false,
      });
    };
    frame.current = requestAnimationFrame(loop);
    return () => {
      alive = false;
      cancelAnimationFrame(frame.current);
    };
  }, [pauseBacking, publish, stop]);

  useEffect(() => {
    return () => {
      stop();
      const audio = playerRef.current;
      playerRef.current = null;
      if (audio) quietly("remove", () => audio.remove());
    };
  }, [stop]);

  /** Live score clock. Updated every animation frame, unlike `snap.scoreTime` which is throttled for React. */
  const getScoreTime = useCallback(() => scoreRef.current, []);

  /** Stop and return to 0:00 (or wait to play's first note of the shown hand). */
  const reset = useCallback(() => {
    stop();
    seek(0, false);
  }, [seek, stop]);

  return { ...snap, duration, seek, toggle, onNote, stop, reset, getScoreTime };
}
