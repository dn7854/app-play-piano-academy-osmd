import { ApiError, flowEndpointMissing, normalizeFlow } from "../api/client";
import { parseMidi, type MidiNote } from "./midi";
import { notesFromEmbed, osmdHalfToneToMidi, parseEmbedCommand, parseEmbedEvent, protocolCompatible, PROTOCOL_VERSION, wholeToSeconds } from "./protocol";
import { pageContainScale } from "./embedScale";
import { matchAnyExpected, nextEventTime, openingAnchor, waitChordAt, waitingNotes } from "./notes";
import { soundingEvents, tagHands, waitStartTime } from "./wait-hands";
import { clampTempo, countIn, defaultBackingIndex, tempoBounds } from "./tempo";
import { gateForSensitivity } from "./pitch";
import { sessionAttempts } from "../audio/sessionProfile";
import { parseStudioView, scoreTapSeeks, showsKeyboard, showsScore, viewCursorHidden } from "./studioView";
import { clampPinchZoom, parseAppScoreEvent, PINCH_ZOOM_MAX, PINCH_ZOOM_MIN, PINCH_ZOOM_UNDERSHOOT } from "../score/embedPatch";
import { isPreviewLocked, PREVIEW_SECONDS } from "./preview-limit";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function midiBytes() {
  const bytes: number[] = [];
  const push = (...values: number[]) => bytes.push(...values);
  push(0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0);
  const track: number[] = [];
  const add = (...values: number[]) => track.push(...values);
  add(0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20);
  add(0x00, 0x90, 60, 100);
  add(0x83, 0x60, 0x80, 60, 0);
  add(0x00, 0xff, 0x2f, 0x00);
  push(0x4d, 0x54, 0x72, 0x6b, (track.length >> 24) & 0xff, (track.length >> 16) & 0xff, (track.length >> 8) & 0xff, track.length & 0xff, ...track);
  return Uint8Array.from(bytes);
}

const parsed = parseMidi(midiBytes(), 120);
assert(parsed.notes.length === 1, "midi note count");
assert(Math.abs(parsed.notes[0].time) < 0.02, "midi start");
assert(Math.abs(parsed.notes[0].duration - 0.5) < 0.05, `midi duration ${parsed.notes[0].duration}`);
assert(parsed.notes[0].note === 60, "midi pitch");

assert(Math.abs(wholeToSeconds(1, 60) - 4) < 1e-9, "whole note at 60");
assert(Math.abs(wholeToSeconds(0.25, 50) - 1.2) < 1e-9, "quarter at 50");

const bounds = tempoBounds(100);
assert(bounds.min === 55 && bounds.max === 100, "tempo bounds");
assert(clampTempo(80, 10) === 44, "tempo floor");
assert(clampTempo(80, 90) === 80, "tempo ceiling");

assert(protocolCompatible(PROTOCOL_VERSION), "protocol 1");
assert(!protocolCompatible(2), "protocol reject");
assert(parseEmbedCommand({ type: "setLayout", layout: "landscape-phone" })?.type === "setLayout", "setLayout");
assert(parseEmbedCommand({ type: "cursor", time: 1.2, color: "green" })?.type === "cursor", "cursor");
assert(parseEmbedCommand({ type: "seek", time: 2 })?.type === "seek", "seek");
assert(parseEmbedCommand({ type: "setPlaybackActive", active: true })?.type === "setPlaybackActive", "playback");
assert(parseEmbedCommand({ type: "setZoom", zoom: 9 })?.type === "setZoom", "zoom");
assert(parseEmbedCommand({ type: "load", musicXmlUrl: "data:application/xml,hi" }) == null, "data url rejected");
assert(parseEmbedCommand({ type: "transport" }) == null, "old transport rejected");

const loaded = parseEmbedEvent(
  JSON.stringify({
    type: "loaded",
    protocolVersion: 1,
    pieceId: "piece",
    bpm: 60,
    timeSignature: "4/4",
    keySignature: "C",
    measuresPerSystem: null,
    pageCount: 1,
    measures: [{ index: 0, number: 1, startWhole: 0, durationWhole: 1, startSeconds: 0, timeSignature: "4/4" }],
    notes: [
      { index: 0, measureIndex: 0, whole: 0, seconds: 0, pitches: [{ midi: 48, staff: 1 }, { midi: 52, staff: 1 }] },
      { index: 1, measureIndex: 0, whole: 0.25, seconds: 1, pitches: [{ midi: 55, staff: 1 }] },
    ],
  }),
);
assert(loaded?.kind === "loaded", "loaded kind");
if (loaded?.kind === "loaded") {
  const flat = notesFromEmbed(loaded.score.notes);
  assert(flat.length === 3, "three pitches");
  assert(waitingNotes(flat, 0).sort().join() === "60,64", "waiting chord");
  assert(matchAnyExpected(329.6, [60, 64]) === 64, "any note of the chord");
  assert(flat[2].time === 1, "next step time");
  assert(flat[0].note === 60 && flat[2].note === 67, "osmd halfTone becomes midi");
  assert(openingAnchor(flat) === 64, "opening anchor is the highest note of the first chord");
}

// Wait to play follows the hand toggles. Two staves, the left hand starts first (60 bpm: seconds = beats).
{
  const step = (index: number, seconds: number, pitches: [number, number][]) => ({
    index,
    measureIndex: 0,
    whole: seconds / 4,
    seconds,
    pitches: pitches.map(([midi, staff]) => ({ midi, staff })),
  });
  // OSMD half tones: midi - 12.
  const steps = notesFromEmbed([
    step(0, 0, [[36, 2]]), // LH C3
    step(1, 1, [[43, 2]]), // LH G3
    step(2, 2, [[52, 1], [36, 2]]), // RH E4 + LH C3
    step(3, 3, [[55, 1]]), // RH G4
    step(4, 4, [[48, 1], [48, 2]]), // C4 played by both hands
  ]);
  const m = (time: number, note: number, channel: number): MidiNote => ({ time, duration: 0.5, note, velocity: 90, track: 0, channel });
  const midiList = [m(0, 48, 1), m(1, 55, 1), m(2, 64, 0), m(2, 48, 1), m(3, 67, 0), m(4, 60, 0), m(4, 60, 1)];
  const tagged = tagHands(steps, midiList);
  const at = (hidden: ("right" | "left")[]) => soundingEvents(tagged, hidden);
  const start = (hidden: ("right" | "left")[], t = 0, waitMode = true) => waitStartTime(t, at(hidden), { waitMode, hidden });
  const pitches = (list: { note: number }[]) => list.map((n) => n.note).sort((a, b) => a - b).join();

  // Windows: 50 ms for the current chord, 20 ms for the next one.
  const win = waitChordAt([{ time: 1, duration: 1, note: 60 }, { time: 1.04, duration: 1, note: 64 }, { time: 1.06, duration: 1, note: 67 }], 1);
  assert(pitches(win) === "60,64", "chord window is 50 ms");
  const nextGroup = waitChordAt([{ time: 2, duration: 1, note: 60 }, { time: 2.015, duration: 1, note: 64 }, { time: 2.03, duration: 1, note: 67 }], 0);
  assert(pitches(nextGroup) === "60,64", "next chord window is 20 ms");
  assert(waitingNotes(steps, 0).join() === "48", "waitingNotes still returns pitches");

  // Hands are marked from the MIDI channels, shared notes carry both, staff is the fallback.
  assert(tagged[0].hands?.join() === "left", "LH step is left");
  assert(tagged[2].hands?.join() === "right" && tagged[3].hands?.join() === "left", "chord notes split by hand");
  assert(tagged[tagged.length - 2].hands?.length === 2, "unison note belongs to both hands");
  const noMatch = tagHands(notesFromEmbed([step(0, 0, [[100, 1]]), step(1, 1, [[100, 2]])]), midiList);
  assert(noMatch[0].hands?.join() === "right" && noMatch[1].hands?.join() === "left", "no MIDI match uses the staff");
  assert(tagHands(steps, []) === steps, "no MIDI file leaves notes unmarked");
  assert(soundingEvents(steps, ["left"]).length === steps.length, "unmarked notes are never hidden");
  const fromMidi = tagHands(midiList, midiList);
  assert(fromMidi[0].hands?.join() === "left" && fromMidi[2].hands?.join() === "right", "MIDI notes use their channel");

  // Both hands: nothing hidden, starts on the very first note.
  assert(at([]).length === steps.length, "both hands keep every note");
  assert(start([]) === 0 && waitingNotes(at([]), 0).join() === "48", "both hands start at 0");

  // Right hand only: waits for the right hand, starts on its first note (2 s), skips the left hand's.
  assert(at(["left"]).every((n) => n.hands?.includes("right")), "left hand dropped");
  assert(start(["left"]) === 2, "right hand starts on its first note");
  assert(waitingNotes(at(["left"]), 0).join() === "64", "right hand waits for E4 only");
  assert(waitingNotes(at(["left"]), 2).join() === "64", "same chord once parked");
  assert(nextEventTime(at(["left"]), 2, 8) === 3, "right hand steps to its next note");
  assert(nextEventTime(at(["left"]), 3, 8) === 4, "then to the shared note");
  assert(nextEventTime(at(["left"]), 4, 8) === 8, "then to the end");

  // Left hand only: starts at 0, skips the right hand's chord notes.
  assert(start(["right"]) === 0, "left hand starts at 0");
  assert(waitingNotes(at(["right"]), 2).join() === "48", "left hand waits for C3 only in the chord");
  assert(nextEventTime(at(["right"]), 0, 8) === 1 && nextEventTime(at(["right"]), 1, 8) === 2, "left hand steps");
  assert(waitingNotes(at(["right"]), 3).join() === "60", "left hand skips the right hand's G4 to the shared note");

  // Wait off, both hidden, and anywhere but the start: unchanged.
  assert(start(["left"], 0, false) === 0, "wait off never moves the start");
  assert(start(["left", "right"]) === 0, "both hands hidden leaves the start");
  assert(start(["left"], 2.5) === 2.5 && start(["left"], 1) === 1, "mid piece is left alone");

  // Selection change while stopped: the start follows the toggles (right only -> both -> left only -> right only).
  const seq = [["left"], [], ["right"], ["left"]].map((hidden) => start(hidden as ("right" | "left")[]));
  assert(seq.join() === "2,0,0,2", "start follows the selection");

  // Restart: seeking to 0 lands on the same start again.
  assert(start(["left"], 0) === start(["left"], 0.0005), "restart lands on the start");

  // Pickup: the right hand has a pickup note at 0, the left hand enters a bar later.
  const pick = notesFromEmbed([step(0, 0, [[52, 1]]), step(1, 1, [[40, 2], [55, 1]]), step(2, 2, [[57, 1]])]);
  const pickTagged = tagHands(pick, [m(0, 64, 0), m(1, 52, 1), m(1, 67, 0), m(2, 69, 0)]);
  const pickStart = (hidden: ("right" | "left")[]) => waitStartTime(0, soundingEvents(pickTagged, hidden), { waitMode: true, hidden });
  assert(pickStart(["left"]) === 0, "right hand pickup starts at 0");
  assert(pickStart(["right"]) === 1, "left hand skips the pickup");
  assert(pickStart([]) === 0, "both hands start on the pickup");
}

// Score view hides the highlight bar at the start until Play; other views never hide it.
assert(viewCursorHidden("view", false, 0), "score view hides the bar at the start");
assert(!viewCursorHidden("view", true, 0), "pressing Play shows it");
assert(!viewCursorHidden("view", false, 12.5), "paused mid-piece keeps it");
assert(viewCursorHidden("view", false, 0.01), "rewound to the start hides it again");
assert(viewCursorHidden("view", false, 2, 2), "wait to play's parked start counts as the start");
assert(!viewCursorHidden("score", false, 0) && !viewCursorHidden("waterfall", false, 0), "Keys and Waterfall views never hide it");

// Pinch zoom and page badge messages from the score patch.
assert(PINCH_ZOOM_MIN === 1 && PINCH_ZOOM_MAX === 3, "zoom range is 100% to 300%, matching the zoom slider");
assert(clampPinchZoom(4) === 3 && clampPinchZoom(0.2) === 1 && clampPinchZoom(0.85) === 1 && clampPinchZoom(1.37) === 1.37, "zoom clamp never rests below 100%");
assert(PINCH_ZOOM_UNDERSHOOT < 1 && PINCH_ZOOM_UNDERSHOOT > 0.5, "a live pinch may dip a little under 100%");

// Score view: tapping the score does not seek while playback is not running.
assert(!scoreTapSeeks("view", false), "score view, stopped: a tap does not seek");
assert(scoreTapSeeks("view", true), "score view, playing: a tap still seeks");
assert(scoreTapSeeks("score", false) && scoreTapSeeks("waterfall", false), "Keys view keeps tap to seek");
const pageMsg = parseAppScoreEvent(JSON.stringify({ type: "d8rPage", page: 2, count: 5 }));
assert(pageMsg?.kind === "page" && pageMsg.page === 2 && pageMsg.count === 5, "page message");
assert(parseAppScoreEvent(JSON.stringify({ type: "d8rPage", page: 0, count: 5 })) === null, "page 0 rejected");
const zoomMsg = parseAppScoreEvent(JSON.stringify({ type: "d8rZoom", zoom: 1.5 }));
assert(zoomMsg?.kind === "zoom" && zoomMsg.zoom === 1.5, "zoom message");
assert(parseAppScoreEvent(JSON.stringify({ type: "ready", protocolVersion: 1 })) === null, "embed messages pass through");
assert(parseAppScoreEvent("not json") === null, "bad json ignored");

assert(osmdHalfToneToMidi(48) === 60, "middle C");
assert(osmdHalfToneToMidi(9) === 21, "A0");
assert(osmdHalfToneToMidi(96) === 108, "C8");
assert(osmdHalfToneToMidi(200) === 108, "midi ceiling");
assert(osmdHalfToneToMidi(-40) === 21, "midi floor");

const naturalH = 1152 * 297 / 210;
const byHeight = pageContainScale(800, 400, 1152, naturalH, 1);
assert(byHeight != null && Math.abs(byHeight - 400 / naturalH) < 1e-9, "page fits the slot height");
const byWidth = pageContainScale(400, 2000, 1152, naturalH, 1);
assert(byWidth != null && Math.abs(byWidth - 400 / 1152) < 1e-9, "page fits the slot width");
const grown = pageContainScale(2304, 4000, 1152, naturalH, 1);
assert(grown != null && Math.abs(grown - 2) < 1e-9, "page can grow to fill a large slot");
const zoomed = pageContainScale(800, 400, 1152, naturalH, 2);
assert(zoomed != null && byHeight != null && Math.abs(zoomed - byHeight * 2) < 1e-9, "page keeps the zoom");
assert(pageContainScale(10, 400, 1152, naturalH, 1) == null, "page ignores a tiny slot");
const fitWidth = pageContainScale(800, 400, 1152, naturalH, 1, "width");
assert(fitWidth != null && Math.abs(fitWidth - 800 / 1152) < 1e-9, "landscape base is fit width");
const fitHeight = pageContainScale(800, 400, 1152, naturalH, 1, "height");
assert(fitHeight != null && Math.abs(fitHeight - 400 / naturalH) < 1e-9, "portrait base is fit height");
assert(defaultBackingIndex([]) === -1, "no backing stays none");
assert(defaultBackingIndex(["Piano"]) === 0, "one piano track is selected");
assert(defaultBackingIndex(["Orchestra"]) === 0, "one orchestra track is selected");
assert(defaultBackingIndex(["Piano", "Orchestra"]) === 1, "orchestra wins over piano");
assert(defaultBackingIndex(["Piano", "Piano 2"]) === 0, "all-piano picks the first");
const [twoFourClicks, twoFourUnit] = countIn("2/4");
assert(twoFourClicks === 4 && twoFourUnit === 1, "2/4 counts four quarters");
const [fourFourClicks, fourFourUnit] = countIn("4/4");
assert(fourFourClicks === 4 && fourFourUnit === 1, "4/4 counts four quarters");
const [threeFourClicks, threeFourUnit] = countIn("3/4");
assert(threeFourClicks === 3 && threeFourUnit === 1, "3/4 counts three quarters");
const [sixEightClicks, sixEightUnit] = countIn("6/8");
assert(sixEightClicks === 6 && sixEightUnit === 0.5, "6/8 counts six eighths");
const [threeEightClicks, threeEightUnit] = countIn("3/8");
assert(threeEightClicks === 3 && threeEightUnit === 0.5, "3/8 counts three eighths");
const [sixFourClicks, sixFourUnit] = countIn("6/4");
assert(sixFourClicks === 6 && sixFourUnit === 1, "6/4 counts six quarters");
const [fiveEightClicks, fiveEightUnit] = countIn("5/8");
assert(fiveEightClicks === 5 && fiveEightUnit === 0.5, "5/8 counts five eighths");
const [missingClicks, missingUnit] = countIn(null);
assert(missingClicks === 4 && missingUnit === 1, "missing meter counts four quarters");

assert(isPreviewLocked(true, PREVIEW_SECONDS), "preview locks at 20");
assert(!isPreviewLocked(false, 30), "free piece");
assert(!isPreviewLocked(true, 19.9), "still inside the preview");

const ipad = gateForSensitivity(0.78);
const phone = gateForSensitivity(0.22);
assert(ipad.rmsMin < phone.rmsMin, "ipad hears quieter notes");

const padRecord = sessionAttempts("record", true);
const phoneRecord = sessionAttempts("record", false);
const playback = sessionAttempts("playback", true);
assert(padRecord[0].iosMode === "measurement", "ipad record prefers measurement");
assert(!padRecord[0].iosOptions.includes("defaultToSpeaker"), "measurement skips defaultToSpeaker");
assert(phoneRecord[0].iosMode === "default" && phoneRecord[0].iosOptions.includes("defaultToSpeaker"), "iphone record uses the speaker");
assert(phoneRecord.every((profile) => profile.iosCategory === "playAndRecord"), "record stays playAndRecord");
assert(!phoneRecord.some((profile) => profile.iosMode === "measurement" && profile.iosOptions.includes("defaultToSpeaker")), "no measurement plus speaker");
assert(playback[0].iosCategory === "playback" && playback[0].iosOptions.join() === "mixWithOthers", "playback mixes");
assert(!playback.some((profile) => profile.iosOptions.includes("allowBluetoothA2DP") || profile.allowsRecording), "playback stays playback");

assert(parseStudioView(null) === "score", "view defaults to keys");
assert(parseStudioView("nope") === "score", "unknown view falls back");
assert(showsScore("view") && !showsKeyboard("view"), "score-only hides the keyboard");
assert(showsScore("score") && showsKeyboard("score"), "keys mode keeps the score");
assert(!showsScore("waterfall") && showsKeyboard("waterfall"), "waterfall replaces the score");

const flow = normalizeFlow({
  sections: [
    {
      id: "level-2",
      title: "Level 2",
      description: "Next",
      position: 1,
      tiles: [
        {
          id: "placement-b",
          position: 0,
          piece: {
            id: "piece-b",
            slug: "minuet",
            title: "Minuet in G",
            composer: "Christian Petzold",
            difficulty: "Beginner",
            tempo: 108,
            timeSignature: "3/4",
            imageUrl: null,
            isPremium: false,
            hasPdf: false,
          },
        },
      ],
    },
    {
      id: "level-1",
      title: "Level 1",
      description: "First scores on the path.",
      position: 0,
      tiles: [
        {
          id: "placement-late",
          position: 1,
          piece: {
            id: "piece-a",
            slug: "fur-elise",
            title: "Für Elise",
            composer: "Ludwig van Beethoven",
            difficulty: "nope",
            tempo: "120",
            timeSignature: "3/8",
            imageUrl: "/covers/elise.jpg",
            isPremium: true,
            hasPdf: true,
          },
        },
        { id: "placement-bad", position: 2, piece: { title: "Missing id" } },
        {
          id: "placement-early",
          position: 0,
          piece: {
            id: "piece-c",
            slug: "ode",
            title: "Ode to Joy",
            composer: null,
            difficulty: null,
            imageUrl: "https://cdn.example/ode.jpg",
            isPremium: "true",
          },
        },
      ],
    },
    { id: "empty-level", title: "Empty", position: 2, tiles: [] },
  ],
});
assert(flow.map((section) => section.id).join() === "level-1,level-2", "flow section order");
assert(flow[0].tiles.map((tile) => tile.id).join() === "placement-early,placement-late", "flow tile order");
assert(flow[0].tiles[0].id !== flow[0].tiles[0].piece.id, "tile id is the placement");
assert(flow[0].tiles[0].piece.imageUrl === "https://cdn.example/ode.jpg", "absolute cover kept");
assert(flow[0].tiles[1].piece.imageUrl === null, "relative cover dropped");
assert(flow[0].tiles[1].piece.difficulty === null, "unknown difficulty");
assert(flow[0].tiles[1].piece.isPremium === true, "premium flag");
assert(flow[0].tiles[1].piece.tempo === 120, "tempo number");
assert(normalizeFlow({ sections: [] }).length === 0, "empty flow");
assert(normalizeFlow(null).length === 0, "missing flow");
assert(flowEndpointMissing(new ApiError("missing", 404, "http")), "404 hides flow");
assert(flowEndpointMissing(new ApiError("signin", 302, "unavailable")), "signin hides flow");
assert(!flowEndpointMissing(new ApiError("down", 500, "http")), "500 keeps flow");
assert(!flowEndpointMissing(new ApiError("offline", null, "network")), "network is not a missing route");

console.log("selfcheck ok");
