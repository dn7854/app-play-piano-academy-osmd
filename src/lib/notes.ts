export type Hand = "right" | "left";

export type TimedNote = {
  time: number;
  duration: number;
  note: number;
  measure?: number;
  /** Score staff of the note (1 treble, 2 bass). Only notes from the score steps carry it. */
  staff?: number;
  /** Hands whose MIDI notes this note is. Unset when unknown; such a note is never hidden. */
  hands?: Hand[];
};

/** The chord at `scoreTime`: the notes starting within 50 ms of it, else the next chord (notes within 20 ms of the next note). */
export function waitChordAt<T extends TimedNote>(notes: T[], scoreTime: number): T[] {
  let group = notes.filter((note) => note.time >= scoreTime - 0.01 && note.time <= scoreTime + 0.05);
  if (!group.length) {
    const next = notes.find((note) => note.time > scoreTime + 0.01);
    if (next) group = notes.filter((note) => Math.abs(note.time - next.time) < 0.02);
  }
  return group;
}

/** The chord the player must hit: every note that starts together. Any one of them advances. */
export function waitingNotes(notes: TimedNote[], scoreTime: number): number[] {
  return [...new Set(waitChordAt(notes, scoreTime).map((note) => note.note))];
}

export function nextEventTime(notes: TimedNote[], scoreTime: number, duration: number) {
  const next = notes.find((note) => note.time > scoreTime + 0.06);
  return next ? next.time : duration;
}

/** Highest pitch of the first chord. The keyboard centers on this once, then stays put. */
export function openingAnchor(notes: TimedNote[]): number | null {
  if (!notes.length) return null;
  let start = notes[0].time;
  for (const note of notes) if (note.time < start) start = note.time;
  let highest = -Infinity;
  for (const note of notes) {
    if (Math.abs(note.time - start) < 0.02 && note.note > highest) highest = note.note;
  }
  return Number.isFinite(highest) ? highest : null;
}

export function soundingNotes(notes: TimedNote[], scoreTime: number): number[] {
  const midis = notes.filter((note) => scoreTime >= note.time && scoreTime <= note.time + note.duration).map((note) => note.note);
  return [...new Set(midis)];
}

export function nearestMidi(hz: number) {
  return Math.round(69 + 12 * Math.log2(hz / 440));
}

/** Advance when any expected pitch is heard, within `cents` of that note. No full-chord check. */
export function matchAnyExpected(hz: number | null, expected: number[], cents = 50): number | null {
  if (hz == null || hz < 40 || hz > 4200 || !expected.length) return null;
  const midi = nearestMidi(hz);
  if (!expected.includes(midi)) return null;
  const target = 440 * 2 ** ((midi - 69) / 12);
  const off = Math.abs(1200 * Math.log2(hz / target));
  return off <= cents ? midi : null;
}
