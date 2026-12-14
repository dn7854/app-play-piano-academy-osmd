/** Same three studio views as academy-studio: score only, score plus keyboard, waterfall. */
export type StudioView = "view" | "score" | "waterfall";

export const STUDIO_VIEWS: { id: StudioView; label: string }[] = [
  { id: "view", label: "Score" },
  { id: "score", label: "Keys" },
  { id: "waterfall", label: "Waterfall" },
];

export function parseStudioView(value: string | null | undefined): StudioView {
  if (value === "view" || value === "score" || value === "waterfall") return value;
  return "score";
}

/** Score-only hides the on-screen keyboard. */
export function showsKeyboard(mode: StudioView) {
  return mode !== "view";
}

/**
 * Score view (no keyboard): the highlight bar is hidden at the start of the piece
 * until Play is pressed, then follows playback. Stopped and back at the start
 * (0, or wait to play's first note of the shown hand) it is hidden again.
 */
export function viewCursorHidden(mode: StudioView, transportOn: boolean, scoreTime: number, startTime = 0) {
  if (mode !== "view" || transportOn) return false;
  return scoreTime < 0.05 || Math.abs(scoreTime - startTime) < 0.001;
}

/**
 * Tapping a note on the score seeks there. In the score view (no keyboard) a tap
 * does nothing while playback is not running, so the highlight and the seekbar
 * stay where they are. While playing, and in the other views, taps seek as before.
 */
export function scoreTapSeeks(mode: StudioView, playing: boolean) {
  return mode !== "view" || playing;
}

/** Waterfall replaces the engraved score with falling notes. */
export function showsScore(mode: StudioView) {
  return mode !== "waterfall";
}
