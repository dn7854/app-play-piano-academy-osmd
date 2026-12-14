import { waitChordAt, type Hand, type TimedNote } from "./notes";

/**
 * Wait to play and the Right hand / Left hand toggles.
 *
 * The toggles hide a hand's notes on the keyboard. Wait to play has to follow
 * them: it waits only for the shown hands, and it starts on the first note of the
 * shown hands. Same rule as the website player (`soundingEvents`, `waitChordAt`,
 * `waitStartTime`), with the hands in place of its MIDI tracks.
 */

/** The piece MIDI keeps the right hand on channel 0 and the left hand on channel 1. */
export function handOfChannel(channel: number): Hand | null {
  return channel === 0 ? "right" : channel === 1 ? "left" : null;
}

/** Score staff 1 is the treble staff (right hand), staff 2 the bass staff (left hand). */
export function handOfStaff(staff: number | undefined): Hand | null {
  return staff === 1 ? "right" : staff === 2 ? "left" : null;
}

type MidiLike = { time: number; note: number; channel: number };

/** A score step and its MIDI note are the same note when the pitch matches and the times agree to this. */
const MATCH_SECONDS = 0.05;
const SAME_SECONDS = 0.005;
/** The piece start counts as "at the start" up to this time. */
const START_EPS = 0.001;
const BOTH_HANDS = 2;

/**
 * Marks every note with the hand(s) it belongs to.
 * A note that carries its own MIDI channel uses it. A score step is matched to the
 * MIDI note of the same pitch at the same time (both hands when both match, so a
 * shared note stays while either hand is shown). A step with no MIDI match falls
 * back to its staff. Without a MIDI file nothing is marked: the toggles cannot
 * apply, the keyboard shows every note too.
 */
export function tagHands<T extends TimedNote & { channel?: number }>(steps: T[], midi: MidiLike[]): T[] {
  if (!midi.length) return steps;
  const byPitch = new Map<number, { time: number; hand: Hand }[]>();
  for (const item of midi) {
    const hand = handOfChannel(item.channel);
    if (!hand) continue;
    const list = byPitch.get(item.note);
    if (list) list.push({ time: item.time, hand });
    else byPitch.set(item.note, [{ time: item.time, hand }]);
  }
  return steps.map((step) => {
    if (typeof step.channel === "number") {
      const own = handOfChannel(step.channel);
      return { ...step, hands: own ? [own] : undefined };
    }
    let best = Infinity;
    const near = (byPitch.get(step.note) ?? []).filter((item) => {
      const gap = Math.abs(item.time - step.time);
      if (gap > MATCH_SECONDS) return false;
      if (gap < best) best = gap;
      return true;
    });
    const hands = [...new Set(near.filter((item) => Math.abs(item.time - step.time) - best <= SAME_SECONDS).map((item) => item.hand))];
    if (hands.length) return { ...step, hands };
    const staff = handOfStaff(step.staff);
    return { ...step, hands: staff ? [staff] : undefined };
  });
}

/** The notes wait to play may ask for: notes of hidden hands are dropped. Unmarked notes stay. */
export function soundingEvents<T extends TimedNote>(notes: T[], hidden: Hand[]): T[] {
  if (!hidden.length) return notes;
  return notes.filter((note) => !note.hands || note.hands.length === 0 || note.hands.some((hand) => !hidden.includes(hand)));
}

/**
 * Where wait to play stands at the start of the piece. With wait to play on and
 * one hand hidden, it is the first chord of the shown hand, so the cursor and the
 * first wait skip the earlier notes of the hidden hand. Anywhere else, or with no
 * hand hidden, or with both hidden, the time is unchanged.
 * The app has no loops, so the website's loop-start case does not apply.
 */
export function waitStartTime(
  t: number,
  events: TimedNote[],
  opts: { waitMode: boolean; hidden: Hand[] },
): number {
  if (!opts.waitMode || opts.hidden.length === 0) return t;
  if (opts.hidden.length >= BOTH_HANDS) return t;
  if (t > START_EPS) return t;
  const chord = waitChordAt(events, t);
  if (chord.length === 0) return t;
  const target = chord[0].time;
  if (target <= t + START_EPS) return t;
  return target;
}