import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Modal, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { StatusBar } from "expo-status-bar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Sharing from "expo-sharing";
import Purchases from "react-native-purchases";
import Slider from "@react-native-community/slider";
import * as Network from "expo-network";
import { ApiError, fetchCollection, fetchPdfUrl, fetchPiece } from "../api/client";
import { cachePath, cachePiece, readPieceMeta, type CachedPiece } from "../api/cache";
import type { PieceDetail, PieceSummary } from "../api/types";
import { KeyboardDock, keyboardMetrics } from "./KeyboardDock";
import { Paywall } from "./Paywall";
import { SidePanel } from "./SidePanel";
import { TempoModal } from "./TempoModal";
import { useMidiController } from "../hooks/useMidiController";
import { recordDiagnostic } from "../lib/diagnostics";
import { notesFromEmbed, type EmbedLayoutName, type LoadedScore } from "../lib/protocol";
import { matchAnyExpected, soundingNotes, type Hand, type TimedNote } from "../lib/notes";
import { soundingEvents, tagHands, waitStartTime } from "../lib/wait-hands";
import { clampTempo, defaultBackingIndex } from "../lib/tempo";
import { usePlayback } from "../playback/usePlayback";
import { usePitch } from "../pitch/usePitch";
import { usePitchSensitivity } from "../pitch/sensitivity";
import { usePurchases } from "../purchases";
import { setAudioSession } from "../audio/session";
import { scoreTapSeeks, showsKeyboard, showsScore, viewCursorHidden } from "../lib/studioView";
import { ACOUSTIC_MIC_KEY, MIDI_TOGGLE_KEY, usePersistedBoolean, usePersistedStudioView } from "../lib/studioPrefs";
import { config } from "../config";
import * as FileSystem from "expo-file-system/legacy";
import { ScoreWebView } from "../score/ScoreWebView";
import { clampPinchZoom } from "../score/embedPatch";
import { TABLET_MIN, fonts, light, studioNav } from "../theme";

function groupBacking(files: { label: string; bpm: number | null; url: string }[]) {
  const groups: { label: string; files: { label: string; bpm: number | null; url: string }[] }[] = [];
  for (const file of files) {
    const found = groups.find((group) => group.label === file.label);
    if (found) found.files.push(file);
    else groups.push({ label: file.label, files: [file] });
  }
  return groups;
}

function pickBacking(
  group: { files: { label: string; bpm: number | null; url: string }[] } | undefined,
  targetBpm: number,
) {
  if (!group || group.files.length === 0) return null;
  const numeric = group.files.filter((file) => file.bpm != null && file.bpm > 0);
  const pool = numeric.length ? numeric : group.files;
  return pool.reduce((best, file) =>
    Math.abs((file.bpm ?? targetBpm) - targetBpm) < Math.abs((best.bpm ?? targetBpm) - targetBpm) ? file : best,
  );
}

const KEY_LIP = 10;

function formatTime(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

function PlayMark({ playing, compact }: { playing: boolean; compact?: boolean }) {
  if (playing) {
    return (
      <View style={[styles.pauseMark, compact && styles.pauseMarkCompact]}>
        <View style={[styles.pauseBar, compact && styles.pauseBarCompact]} />
        <View style={[styles.pauseBar, compact && styles.pauseBarCompact]} />
      </View>
    );
  }
  return <View style={[styles.playMark, compact && styles.playMarkCompact]} />;
}

export function PieceScreen({ id, collection }: { id: string; collection?: string }) {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const tablet = Math.min(width, height) >= TABLET_MIN;
  const landscape = width > height;
  const { pro, appUserId } = usePurchases();
  const [piece, setPiece] = useState<PieceDetail | null>(null);
  const [cached, setCached] = useState<CachedPiece | null>(null);
  const [others, setOthers] = useState<PieceSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const [panel, setPanel] = useState(false);
  const [playMode, setPlayMode] = useState(true);
  const waitMode = !playMode;
  const [zoom, setZoom] = useState(1);
  const [showRight, setShowRight] = useState(true);
  const [showLeft, setShowLeft] = useState(true);
  const [resultOpen, setResultOpen] = useState(false);
  const [selectedBpm, setSelectedBpm] = useState(120);
  const [backingIndex, setBackingIndex] = useState(-1);
  const [tempoOpen, setTempoOpen] = useState(false);
  const [paywall, setPaywall] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [seeking, setSeeking] = useState(false);
  const [seekValue, setSeekValue] = useState(0);
  const [score, setScore] = useState<LoadedScore | null>(null);
  const acoustic = usePersistedBoolean(ACOUSTIC_MIC_KEY, false);
  const midiToggle = usePersistedBoolean(MIDI_TOGGLE_KEY, false);
  const [viewMode, setViewMode] = usePersistedStudioView();
  const micOn = acoustic.hydrated && acoustic.value;
  const midiEnabled = midiToggle.hydrated && midiToggle.value;
  const [sensitivity, setSensitivity] = usePitchSensitivity(tablet);

  useEffect(() => {
    let cancel = false;
    void (async () => {
      setLoading(true);
      setError(null);
      setScore(null);
      const state = await Network.getNetworkStateAsync().catch(() => null);
      const online = state ? state.isConnected !== false && state.isInternetReachable !== false : true;
      if (!cancel) setOffline(!online);
      try {
        const detail = await fetchPiece(id);
        if (cancel) return;
        setPiece(detail);
        setSelectedBpm(detail.tempo || 120);
        setBackingIndex(defaultBackingIndex(groupBacking(detail.mp3Files).map((group) => group.label)));
        const files = await cachePiece(detail);
        if (!cancel) setCached(files);
        if (collection) {
          const group = await fetchCollection(collection).catch(() => null);
          if (group && !cancel) {
            setOthers(group.pieces.filter((item) => item.id !== detail.id && item.slug !== detail.slug));
          }
        }
      } catch (err) {
        const saved = await readPieceMeta(id);
        if (saved && !cancel) {
          setPiece(saved);
          setSelectedBpm(saved.tempo || 120);
          setBackingIndex(defaultBackingIndex(groupBacking(saved.mp3Files).map((group) => group.label)));
          setCached(await cachePiece(saved));
          setOffline(true);
        } else if (!cancel) {
          setError(err instanceof ApiError ? err.message : "This score could not be opened.");
        }
      } finally {
        if (!cancel) setLoading(false);
      }
    })();
    return () => {
      cancel = true;
    };
  }, [collection, id]);

  const pieceBpm = piece?.tempo || score?.bpm || 120;
  const stepNotes = useMemo(() => (score ? notesFromEmbed(score.notes) : []), [score]);
  const notes: TimedNote[] = stepNotes.length ? stepNotes : cached?.midiNotes ?? [];
  const duration = Math.max(
    score?.notes.reduce((max, note) => Math.max(max, note.seconds), 0) ?? 0,
    cached?.midiDuration ?? 0,
  );
  const groups = useMemo(() => groupBacking(piece?.mp3Files ?? []), [piece]);
  const chosen = pickBacking(groups[backingIndex], clampTempo(pieceBpm, selectedBpm));
  const cachedTrack = chosen ? cached?.mp3.find((file) => file.remoteUrl === chosen.url) : null;
  const backing = chosen ? { uri: cachedTrack?.localUri || chosen.url, bpm: chosen.bpm } : null;
  const gated = Boolean(piece?.isPremium) && !pro;

  // Wait to play follows the Right hand / Left hand toggles: it asks only for the shown hands.
  const hiddenHands = useMemo<Hand[]>(() => {
    const hidden: Hand[] = [];
    if (!showRight) hidden.push("right");
    if (!showLeft) hidden.push("left");
    return hidden;
  }, [showLeft, showRight]);
  const waitNotes = useMemo(
    () => soundingEvents(tagHands(notes, cached?.midiNotes ?? []), hiddenHands),
    [notes, cached?.midiNotes, hiddenHands],
  );

  const playback = usePlayback({
    notes,
    waitNotes,
    waitHidden: hiddenHands,
    pieceBpm,
    duration,
    timeSignature: piece?.timeSignature ?? null,
    backing,
    playMode,
    waitMode,
    selectedBpm: clampTempo(pieceBpm, selectedBpm),
    gated,
    onPaywall: () => setPaywall(true),
  });

  const midiNotes = cached?.midiNotes ?? [];
  const visibleNotes = useMemo(() => {
    if (!midiNotes.length) return notes.map((node) => ({ ...node, hand: "right" as const }));
    return midiNotes
      .filter((node) => (node.channel === 0 ? showRight : node.channel === 1 ? showLeft : false))
      .map((node) => ({
        time: node.time,
        duration: node.duration,
        note: node.note,
        hand: (node.channel === 0 ? "right" : "left") as "right" | "left",
      }));
  }, [midiNotes, notes, showLeft, showRight]);
  const activeRight = useMemo(
    () => (playMode ? soundingNotes(visibleNotes.filter((node) => node.hand === "right"), playback.scoreTime) : []),
    [playMode, visibleNotes, playback.scoreTime],
  );
  const activeLeft = useMemo(
    () => (playMode ? soundingNotes(visibleNotes.filter((node) => node.hand === "left"), playback.scoreTime) : []),
    [playMode, visibleNotes, playback.scoreTime],
  );
  const visibleWaiting = playback.waiting.filter((midiNo) => visibleNotes.some((node) => node.note === midiNo));

  useEffect(() => {
    if (playback.ended) setResultOpen(true);
  }, [playback.ended]);

  const pitch = usePitch(micOn, sensitivity);
  const onNoteRef = useRef(playback.onNote);
  onNoteRef.current = playback.onNote;
  const onMidi = useCallback((event: { type: string; noteNumber: number }) => {
    if (event.type === "note-on") onNoteRef.current(event.noteNumber, "midi");
  }, []);
  const midi = useMidiController(midiEnabled, onMidi);
  const micAt = useRef(0);

  useEffect(() => {
    if (!micOn || !waitMode || !playback.playing) return;
    const hit = matchAnyExpected(pitch.liveHz, playback.waiting);
    if (hit == null) return;
    const now = Date.now();
    if (now - micAt.current < 450) return;
    micAt.current = now;
    onNoteRef.current(hit, "mic");
  }, [micOn, pitch.liveHz, playback.playing, playback.waiting, waitMode]);

  useEffect(() => {
    if (!micOn) void setAudioSession("playback");
  }, [micOn]);

  const playEdge = useRef(false);
  useEffect(() => {
    const on = playback.playing || playback.countdown != null;
    if (on && !playEdge.current) {
      recordDiagnostic(
        "play",
        `start midi=${midiEnabled ? "on" : "off"} connected=${midi.isConnected ? "yes" : "no"} name=${midi.deviceName || "none"} mic=${micOn ? "on" : "off"} keep-awake=not-called haptics=not-called`,
      );
    }
    playEdge.current = on;
  }, [midi.deviceName, midi.isConnected, midiEnabled, micOn, playback.countdown, playback.playing]);

  useEffect(() => {
    if (!seeking) setSeekValue(playback.scoreTime);
  }, [playback.scoreTime, seeking]);

  async function onPdf() {
    if (!piece) return;
    setPdfError(null);
    if (piece.pdf.requiresPurchase && !pro) {
      setPaywall(true);
      return;
    }
    try {
      // The context id can still be null right after launch. Ask RevenueCat so the server always gets the id.
      let userId = appUserId;
      if (!userId) {
        try {
          userId = await Purchases.getAppUserID();
        } catch {
          userId = null;
        }
      }
      const pdfUrl = await fetchPdfUrl(piece.id, userId);
      const destination = cachePath(piece.id, "pdf", pdfUrl);
      const file = await FileSystem.downloadAsync(pdfUrl, destination.endsWith(".pdf") ? destination : `${destination}.pdf`);
      const uri = file.uri;
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri, { mimeType: "application/pdf", UTI: "com.adobe.pdf" });
    } catch (err) {
      recordDiagnostic("pdf", `download failed ${err instanceof Error ? err.message : String(err)}`);
      if (err instanceof ApiError && err.kind === "purchase") {
        // Pro is unlocked in the app, so this is the server not confirming it. Do not say "Purchase required".
        setPdfError(
          `Pro is active on this device, but the PDF server could not confirm it (${err.status ?? "?"} ${err.code ?? "error"}). Try Restore purchases on the Pro screen, then try again.`,
        );
      } else {
        setPdfError(err instanceof Error ? err.message : "The PDF could not be downloaded.");
      }
    }
  }

  if (loading && !piece) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={light.sky} />
      </View>
    );
  }
  if (!piece) {
    return (
      <View style={styles.center}>
        <Text style={styles.error}>{error || "This score is not available."}</Text>
        <Pressable onPress={() => router.back()} style={styles.backBtn}>
          <Text style={styles.backText}>Back</Text>
        </Pressable>
      </View>
    );
  }

  const shownBpm = clampTempo(pieceBpm, selectedBpm);
  const panelNode = (
    <SidePanel
      playMode={playMode}
      waitMode={waitMode}
      zoom={zoom}
      bpm={shownBpm}
      backingLabels={groups.map((group) => group.label)}
      backingIndex={backingIndex}
      viewMode={viewMode}
      onViewMode={setViewMode}
      micOn={micOn}
      sensitivity={sensitivity}
      tablet={tablet}
      pitch={pitch}
      midiOn={midiEnabled}
      midiConnected={midi.isConnected}
      midiName={midi.isConnected ? midi.deviceName : null}
      pdfEnabled={piece.pdf.available}
      pro={pro}
      showRight={showRight}
      showLeft={showLeft}
      others={others}
      onPlayMode={() => {
        playback.stop();
        setPlayMode(true);
      }}
      onWait={() => {
        playback.stop();
        setPlayMode(false);
      }}
      onZoom={(value) => setZoom(clampPinchZoom(value))}
      onTempo={() => setTempoOpen(true)}
      onBacking={setBackingIndex}
      onMic={() => acoustic.setValue(!acoustic.value)}
      onSensitivity={setSensitivity}
      onRight={() => setShowRight((value) => !value)}
      onLeft={() => setShowLeft((value) => !value)}
      onMidi={() => midiToggle.setValue(!midiToggle.value)}
      onPdf={() => void onPdf()}
      onPiece={(next) => router.replace({ pathname: "/piece/[id]", params: { id: next.slug || next.id, collection: collection ?? "" } })}
      onClose={() => setPanel(false)}
    />
  );

  const counting = playback.countdown != null;
  const transportOn = playback.playing || counting || playback.arming;
  const cursorHidden = viewCursorHidden(
    viewMode,
    transportOn,
    playback.scoreTime,
    waitStartTime(0, waitNotes, { waitMode, hidden: hiddenHands }),
  );
  const phoneLandscape = landscape && !tablet;
  // The cutout is often reported on one side only. Phone landscape uses that larger inset on the right too.
  const edgeRight = phoneLandscape ? Math.max(insets.left, insets.right) : insets.right;
  const navTop = insets.top + studioNav.padB;
  const navLeft = insets.left + studioNav.padH;
  const navRight = edgeRight + studioNav.padH;
  const keyMetrics = keyboardMetrics(tablet, landscape);

  const goBack = () => (router.canGoBack() ? router.back() : router.replace("/"));
  const scoreShown = showsScore(viewMode);
  const keysShown = showsKeyboard(viewMode);
  const stageBleed = landscape && scoreShown;

  return (
    <View style={[styles.screen, stageBleed && styles.stageBleed]}>
      <StatusBar style="light" hidden={Platform.OS === "android"} />
      {phoneLandscape ? null : (
        <View style={[styles.header, { paddingTop: insets.top, paddingLeft: navLeft, paddingRight: navRight }]}>
          <View style={styles.navRow}>
            <Pressable onPress={goBack} style={styles.iconBtn} accessibilityLabel="Back to the library">
              <Text style={styles.iconText}>‹</Text>
            </Pressable>
            <View style={styles.headerText}>
              <Text style={styles.headerTitle} numberOfLines={1}>{piece.title}</Text>
              <Text style={styles.headerSub} numberOfLines={1}>
                {piece.composer || "D8R Piano"}
                {offline ? " · Saved on device" : ""}
              </Text>
            </View>
            <Pressable onPress={() => setPanel(true)} style={styles.iconBtn} accessibilityLabel="Open studio panel">
              <Text style={styles.iconText}>☰</Text>
            </Pressable>
          </View>
        </View>
      )}
      <View style={styles.column}>
        <View
          pointerEvents={scoreShown ? "auto" : "none"}
          style={scoreShown ? [
            styles.score,
            {
              paddingLeft: insets.left,
              paddingRight: edgeRight,
              backgroundColor: light.stage,
            },
          ] : styles.scoreParked}
        >
          <ScoreWebView
            pieceId={piece.id}
            remoteXmlUrl={piece.musicXmlUrl}
            xmlText={cached?.xmlText ?? null}
            offline={offline}
            scoreTime={playback.scoreTime}
            bpm={pieceBpm}
            timeSignature={piece.timeSignature}
            keySignature={piece.keySignature}
            measuresPerSystem={piece.measuresPerSystem}
            playing={playback.playing}
            waitMode={waitMode}
            layout={(landscape ? (tablet ? "landscape-tablet" : "landscape-phone") : "portrait") satisfies EmbedLayoutName}
            zoom={zoom}
            cursorHidden={cursorHidden}
            onPinchZoom={(value) => setZoom(clampPinchZoom(value))}
            onLoaded={setScore}
            onNoteTapped={(tap) => {
              if (scoreTapSeeks(viewMode, playback.playing)) playback.seek(tap.time, playback.playing);
            }}
          />
        </View>
        {scoreShown ? (
          <View style={[
            styles.seek,
            !tablet && styles.seekPhone,
            {
              paddingLeft: 10 + insets.left,
              paddingRight: 10 + edgeRight,
              paddingBottom: keysShown ? (tablet ? 6 : 2) : KEY_LIP + insets.bottom,
            },
          ]}>
            <Pressable onPress={playback.toggle} style={[styles.play, !tablet && styles.playPhone]} accessibilityLabel={transportOn ? "Pause" : "Play"}>
              <PlayMark playing={transportOn} compact={!tablet} />
            </Pressable>
            <Text style={styles.time}>{formatTime(seeking ? seekValue : playback.scoreTime)}</Text>
            <Slider
              style={tablet ? { flex: 1 } : { flex: 1, height: 28 }}
              minimumValue={0}
              maximumValue={Math.max(1, duration)}
              value={seeking ? seekValue : playback.scoreTime}
              minimumTrackTintColor="#0284c7"
              maximumTrackTintColor="#d6d3c9"
              thumbTintColor="#0284c7"
              onSlidingStart={() => setSeeking(true)}
              onValueChange={setSeekValue}
              onSlidingComplete={(value) => {
                setSeeking(false);
                playback.seek(value, playback.playing);
              }}
            />
            <Text style={styles.time}>{formatTime(duration)}</Text>
          </View>
        ) : null}
        {pdfError ? <Text style={[styles.pdfError, { paddingLeft: 12 + insets.left }]}>{pdfError}</Text> : null}
        {keysShown ? (
          <View style={[
            scoreShown ? styles.keyWrap : styles.keyWrapFill,
            {
              paddingLeft: insets.left,
              paddingRight: edgeRight,
              paddingBottom: KEY_LIP + insets.bottom,
            },
          ]}>
            <KeyboardDock
              notes={visibleNotes}
              scoreTime={playback.scoreTime}
              activeRight={activeRight}
              activeLeft={activeLeft}
              waiting={visibleWaiting}
              success={playback.success}
              wrong={playback.wrong}
              tablet={tablet}
              landscape={landscape}
              waterfall={!scoreShown}
              waitMode={waitMode}
              getTime={playback.getScoreTime}
              onKey={(note) => playback.onNote(note, "key")}
            />
          </View>
        ) : null}
      </View>
      {phoneLandscape ? (
        <>
          <Pressable onPress={goBack} style={[styles.iconBtn, styles.floatNav, { top: navTop, left: navLeft }]} accessibilityLabel="Back to the library">
            <Text style={styles.iconText}>‹</Text>
          </Pressable>
          <Pressable onPress={() => setPanel(true)} style={[styles.iconBtn, styles.floatNav, { top: navTop, right: navRight }]} accessibilityLabel="Open studio panel">
            <Text style={styles.iconText}>☰</Text>
          </Pressable>
        </>
      ) : null}
      {!scoreShown ? (
        <Pressable
          onPress={playback.toggle}
          accessibilityLabel={transportOn ? "Pause" : "Play"}
          style={[styles.play, styles.floatPlay, { left: 16 + insets.left, bottom: keyMetrics.keyH + KEY_LIP + insets.bottom + 16 }]}
        >
          <PlayMark playing={transportOn} />
        </Pressable>
      ) : null}
      {!scoreShown ? (
        <Pressable
          onPress={playback.reset}
          accessibilityLabel="Back to 0:00"
          style={[styles.play, styles.floatPlay, { left: 16 + 56 + 12 + insets.left, bottom: keyMetrics.keyH + KEY_LIP + insets.bottom + 16 }]}
        >
          <View style={styles.resetMark}>
            <View style={styles.resetBar} />
            <View style={styles.resetTriangle} />
          </View>
        </Pressable>
      ) : null}
      {panel ? (
        <View style={styles.overlay}>
          <Pressable style={styles.dismiss} onPress={() => setPanel(false)} />
          <View style={styles.sheet}>{panelNode}</View>
        </View>
      ) : null}
      <Modal visible={resultOpen} transparent animationType="fade" onRequestClose={() => setResultOpen(false)}>
        <Pressable style={styles.resultScrim} onPress={() => setResultOpen(false)}>
          <Pressable style={styles.resultCard} onPress={() => undefined}>
            <Text style={styles.resultTitle}>Piece complete</Text>
            <Text style={styles.resultBody}>{playback.correctHits} of {notes.length} notes played correctly</Text>
            <Pressable style={styles.resultDone} onPress={() => setResultOpen(false)}>
              <Text style={styles.resultDoneText}>Done</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>
      <TempoModal visible={tempoOpen} pieceBpm={pieceBpm} bpm={shownBpm} onChange={setSelectedBpm} onClose={() => setTempoOpen(false)} />
      <Modal
        visible={counting}
        transparent
        animationType="none"
        statusBarTranslucent
        navigationBarTranslucent
        onRequestClose={playback.toggle}
      >
        <Pressable style={styles.countdown} onPress={playback.toggle} accessibilityLabel="Cancel count-in">
          <Text style={[styles.countdownNum, { fontSize: Math.min(168, Math.round(width * 0.42)) }]}>{playback.countdown}</Text>
        </Pressable>
      </Modal>
      {paywall ? <Paywall onClose={() => setPaywall(false)} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: light.bg },
  stageBleed: { backgroundColor: light.stage },
  center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: light.bg, padding: 24, gap: 12 },
  column: { flex: 1 },
  header: { backgroundColor: studioNav.bg, zIndex: 8, elevation: 8 },
  navRow: {
    minHeight: studioNav.icon,
    paddingTop: studioNav.padB,
    paddingBottom: studioNav.padB,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  headerText: { flex: 1, justifyContent: "center" },
  headerTitle: { fontFamily: fonts.bold, color: studioNav.title, fontSize: 16, lineHeight: 20 },
  headerSub: { fontFamily: fonts.medium, color: studioNav.muted, fontSize: 12, lineHeight: 16 },
  iconBtn: {
    width: studioNav.icon,
    height: studioNav.icon,
    borderRadius: studioNav.icon / 2,
    backgroundColor: studioNav.button,
    borderWidth: 1,
    borderColor: studioNav.buttonEdge,
    alignItems: "center",
    justifyContent: "center",
  },
  floatNav: { position: "absolute", zIndex: 24, elevation: 24 },
  iconText: {
    fontFamily: fonts.bold,
    fontSize: 20,
    lineHeight: 22,
    color: studioNav.title,
    textAlign: "center",
    textAlignVertical: "center",
    includeFontPadding: false,
  },
  score: { flex: 1, zIndex: 1, overflow: "hidden" },
  scoreParked: { position: "absolute", width: "100%", height: 1, opacity: 0, overflow: "hidden", zIndex: 0 },
  seek: { flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 6, backgroundColor: light.bg, zIndex: 6, elevation: 6 },
  seekPhone: { paddingTop: 2, gap: 6 },
  keyWrap: { backgroundColor: "#070b12" },
  keyWrapFill: { flex: 1, backgroundColor: "#05080f" },
  floatPlay: { position: "absolute", zIndex: 12, elevation: 12, width: 56, height: 56, borderRadius: 28 },
  play: { width: 44, height: 44, borderRadius: 22, backgroundColor: "#0a0a0a", alignItems: "center", justifyContent: "center" },
  playPhone: { width: 36, height: 36, borderRadius: 18 },
  playMark: {
    width: 0,
    height: 0,
    marginLeft: 3,
    borderTopWidth: 7,
    borderBottomWidth: 7,
    borderLeftWidth: 12,
    borderTopColor: "transparent",
    borderBottomColor: "transparent",
    borderLeftColor: "#fff",
  },
  playMarkCompact: { marginLeft: 2, borderTopWidth: 5, borderBottomWidth: 5, borderLeftWidth: 9 },
  resetMark: { flexDirection: "row", alignItems: "center", gap: 2 },
  resetBar: { width: 3, height: 16, borderRadius: 1, backgroundColor: "#fff" },
  resetTriangle: {
    width: 0,
    height: 0,
    borderTopWidth: 8,
    borderBottomWidth: 8,
    borderRightWidth: 13,
    borderTopColor: "transparent",
    borderBottomColor: "transparent",
    borderRightColor: "#fff",
  },
  pauseMark: { flexDirection: "row", alignItems: "center", gap: 4 },
  pauseMarkCompact: { gap: 3 },
  pauseBar: { width: 4, height: 14, borderRadius: 1, backgroundColor: "#fff" },
  pauseBarCompact: { width: 3, height: 11 },
  countdown: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.4)",
    alignItems: "center",
    justifyContent: "center",
  },
  countdownNum: {
    fontFamily: fonts.bold,
    color: "#ff7a18",
  },
  time: { fontFamily: fonts.medium, color: light.muted, fontSize: 12, width: 36 },
  pdfError: { fontFamily: fonts.medium, color: "#be123c", paddingHorizontal: 12, paddingBottom: 4 },
  resultScrim: { flex: 1, backgroundColor: "rgba(15,23,42,0.4)", justifyContent: "center", alignItems: "center", padding: 24 },
  resultCard: { width: "100%", maxWidth: 380, borderRadius: 24, backgroundColor: light.white, padding: 20, gap: 10, alignItems: "center" },
  resultTitle: { fontFamily: fonts.bold, fontSize: 22, color: light.ink },
  resultBody: { fontFamily: fonts.regular, fontSize: 15, color: light.muted, textAlign: "center" },
  resultDone: { marginTop: 8, height: 46, borderRadius: 23, backgroundColor: "#0f172a", alignItems: "center", justifyContent: "center", alignSelf: "stretch" },
  resultDoneText: { fontFamily: fonts.bold, color: "#fff" },
  overlay: { ...StyleSheet.absoluteFillObject, flexDirection: "row", zIndex: 40, elevation: 40 },
  dismiss: { flex: 1, backgroundColor: "rgba(0,0,0,0.55)" },
  sheet: { width: "86%", maxWidth: 420, backgroundColor: light.bg },
  error: { fontFamily: fonts.medium, color: light.ink, textAlign: "center" },
  backBtn: { backgroundColor: light.ink, borderRadius: 18, paddingHorizontal: 16, paddingVertical: 8 },
  backText: { fontFamily: fonts.bold, color: "#fff" },
});
