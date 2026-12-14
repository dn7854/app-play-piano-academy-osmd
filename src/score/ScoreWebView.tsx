import { Asset } from "expo-asset";
import * as FileSystem from "expo-file-system/legacy";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import {
  parseEmbedEvent,
  type EmbedCommand,
  type EmbedLayoutName,
  type LoadedScore,
  type NoteTapped,
} from "../lib/protocol";
import { fonts, light } from "../theme";
import { APP_SCORE_PATCH, appScoreCommandScript, parseAppScoreEvent, type AppScoreCommand } from "./embedPatch";

function dispatchScript(command: EmbedCommand) {
  const payload = JSON.stringify(command);
  return `window.dispatchEvent(new MessageEvent("message", { data: ${payload} })); true;`;
}

export function ScoreWebView({
  pieceId,
  remoteXmlUrl,
  xmlText,
  offline,
  scoreTime,
  bpm,
  timeSignature,
  keySignature,
  measuresPerSystem,
  playing,
  waitMode,
  layout,
  zoom,
  cursorHidden = false,
  onLoaded,
  onNoteTapped,
  onPinchZoom,
}: {
  pieceId: string;
  remoteXmlUrl: string | null;
  xmlText: string | null;
  offline: boolean;
  scoreTime: number;
  bpm: number;
  timeSignature: string;
  keySignature: string;
  measuresPerSystem: number | null;
  playing: boolean;
  waitMode: boolean;
  layout: EmbedLayoutName;
  zoom: number;
  /** Hides the highlight bar (score view, at the start, before Play). */
  cursorHidden?: boolean;
  onLoaded: (score: LoadedScore) => void;
  onNoteTapped: (tap: NoteTapped) => void;
  /** Zoom after a two-finger pinch on the page. */
  onPinchZoom?: (zoom: number) => void;
}) {
  const webRef = useRef<WebView>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [notice, setNotice] = useState(offline ? "Offline. Opening the saved score view." : "Opening the score…");
  const onLoadedRef = useRef(onLoaded);
  const onTapRef = useRef(onNoteTapped);
  onLoadedRef.current = onLoaded;
  onTapRef.current = onNoteTapped;
  const onPinchRef = useRef(onPinchZoom);
  onPinchRef.current = onPinchZoom;
  const [page, setPage] = useState<{ page: number; count: number } | null>(null);
  const sentLoad = useRef<string | null>(null);
  const heardReady = useRef(false);

  const send = useCallback((command: EmbedCommand) => {
    try {
      webRef.current?.injectJavaScript(dispatchScript(command));
    } catch {
      // The score view can be dismissed while a command is in flight.
    }
  }, []);

  const sendApp = useCallback((command: AppScoreCommand) => {
    try {
      webRef.current?.injectJavaScript(appScoreCommandScript(command));
    } catch {
      // The score view can be dismissed while a command is in flight.
    }
  }, []);

  const sendLoad = useCallback(() => {
    if (!heardReady.current || !webRef.current) return;
    const meta = {
      pieceId,
      bpm,
      timeSignature,
      keySignature,
      measuresPerSystem,
    };
    if (remoteXmlUrl && !offline) {
      const key = `url:${remoteXmlUrl}`;
      if (sentLoad.current === key) return;
      sentLoad.current = key;
      send({ type: "load", musicXmlUrl: remoteXmlUrl, ...meta });
      return;
    }
    if (!xmlText) return;
    const key = `xml:${xmlText.length}:${pieceId}`;
    if (sentLoad.current === key) return;
    sentLoad.current = key;
    const command = JSON.stringify({ type: "load", ...meta });
    try {
      webRef.current.injectJavaScript(`
      (function () {
        var xml = ${JSON.stringify(xmlText)};
        var url = URL.createObjectURL(new Blob([xml], { type: "application/xml" }));
        var command = ${command};
        command.musicXmlUrl = url;
        window.dispatchEvent(new MessageEvent("message", { data: command }));
      })();
      true;
    `);
    } catch {
      // The score view was not ready.
    }
  }, [bpm, keySignature, measuresPerSystem, offline, pieceId, remoteXmlUrl, send, timeSignature, xmlText]);

  useEffect(() => {
    sentLoad.current = null;
    heardReady.current = false;
    setPhase("loading");
    setHtml(null);
    setPage(null);
    setNotice(offline ? "Offline. Opening the saved score view." : "Opening the score…");
  }, [pieceId, offline]);

  useEffect(() => {
    let cancel = false;
    void (async () => {
      try {
        const asset = Asset.fromModule(require("../../assets/academy-embed/index.html"));
        await asset.downloadAsync();
        if (!asset.localUri) throw new Error("missing embed");
        const text = await FileSystem.readAsStringAsync(asset.localUri);
        if (!cancel) setHtml(text);
      } catch {
        if (!cancel) {
          setPhase("error");
          setNotice("The saved score view could not be opened.");
        }
      }
    })();
    return () => {
      cancel = true;
    };
  }, [pieceId, offline]);

  useEffect(() => {
    if (!heardReady.current) return;
    send({ type: "setLayout", layout });
  }, [layout, send, phase]);

  useEffect(() => {
    if (!heardReady.current) return;
    send({ type: "setPlaybackActive", active: playing });
  }, [playing, send]);

  useEffect(() => {
    if (!heardReady.current) return;
    send({ type: "setZoom", zoom });
  }, [zoom, send]);

  useEffect(() => {
    if (!heardReady.current) return;
    sendApp({ type: "d8rCursor", hidden: cursorHidden });
  }, [cursorHidden, sendApp]);

  useEffect(() => {
    if (!heardReady.current) return;
    send({ type: "cursor", time: scoreTime, color: waitMode ? "green" : "sky" });
  }, [scoreTime, send, waitMode]);

  useEffect(() => {
    sendLoad();
  }, [sendLoad]);

  function onMessage(event: WebViewMessageEvent) {
    const fromPatch = parseAppScoreEvent(event.nativeEvent.data);
    if (fromPatch) {
      if (fromPatch.kind === "page") setPage({ page: fromPatch.page, count: fromPatch.count });
      else onPinchRef.current?.(fromPatch.zoom);
      return;
    }
    const message = parseEmbedEvent(event.nativeEvent.data);
    if (!message) return;
    if (message.kind === "ready") {
      heardReady.current = true;
      try {
        webRef.current?.injectJavaScript(APP_SCORE_PATCH);
      } catch {
        // The patch also runs before the page scripts.
      }
      send({ type: "setLayout", layout });
      send({ type: "setPlaybackActive", active: playing });
      send({ type: "setZoom", zoom });
      sendApp({ type: "d8rCursor", hidden: cursorHidden });
      sendApp({ type: "d8rSync" });
      sendLoad();
      return;
    }
    if (message.kind === "loaded") {
      setPhase("ready");
      onLoadedRef.current(message.score);
      send({ type: "cursor", time: scoreTime, color: waitMode ? "green" : "sky" });
      return;
    }
    if (message.kind === "noteTapped") {
      onTapRef.current(message.tap);
      return;
    }
    if (message.kind === "error") {
      setPhase("error");
      setNotice(message.message);
    }
  }

  const missingOffline = !xmlText && (!remoteXmlUrl || offline);

  return (
    <View style={styles.wrap}>
      {html && !missingOffline ? (
        <WebView
          key={pieceId}
          ref={webRef}
          source={{ html, baseUrl: "https://danijelbrecelj.com" }}
          onMessage={onMessage}
          injectedJavaScriptBeforeContentLoaded={APP_SCORE_PATCH}
          onLoadEnd={() => {
            try {
              webRef.current?.injectJavaScript(APP_SCORE_PATCH);
              webRef.current?.injectJavaScript(dispatchScript({ type: "hello" }));
            } catch {
              setPhase("error");
              setNotice("The score page could not be opened.");
            }
          }}
          onError={() => {
            setPhase("error");
            setNotice("The score page could not be opened.");
          }}
          originWhitelist={["*"]}
          javaScriptEnabled
          domStorageEnabled
          allowsInlineMediaPlayback
          setSupportMultipleWindows={false}
          style={[styles.web, Platform.OS === "android" ? styles.webLayer : null]}
        />
      ) : null}
      {phase === "ready" && page && !missingOffline ? (
        <View style={styles.pageBar} pointerEvents="box-none">
          {zoom > 1.001 ? (
            <Pressable
              onPress={() => sendApp({ type: "d8rFit" })}
              style={styles.pageChip}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Reset zoom to 100 percent"
            >
              <Text style={styles.pageText}>100%</Text>
            </Pressable>
          ) : null}
          {page && page.count > 1 ? (
            <>
              <Pressable
                onPress={() => sendApp({ type: "d8rTurn", dir: -1 })}
                disabled={page.page <= 1}
                style={[styles.pageChip, styles.pageArrow, page.page <= 1 && styles.pageOff]}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Previous page"
              >
                <Text style={styles.pageArrowText}>‹</Text>
              </Pressable>
              <View style={styles.pageChip} pointerEvents="none">
                <Text style={styles.pageText}>{page.page} / {page.count}</Text>
              </View>
              <Pressable
                onPress={() => sendApp({ type: "d8rTurn", dir: 1 })}
                disabled={page.page >= page.count}
                style={[styles.pageChip, styles.pageArrow, page.page >= page.count && styles.pageOff]}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Next page"
              >
                <Text style={styles.pageArrowText}>›</Text>
              </Pressable>
            </>
          ) : page ? (
            <View style={styles.pageChip} pointerEvents="none">
              <Text style={styles.pageText}>{page.page} / {page.count}</Text>
            </View>
          ) : null}
        </View>
      ) : null}
      {phase !== "ready" ? (
        <View style={styles.overlay} pointerEvents="none">
          {phase === "error" || missingOffline ? (
            <Text style={styles.message}>
              {missingOffline ? "This score isn't on the device yet. Open it once while you're online." : notice}
            </Text>
          ) : (
            <>
              <ActivityIndicator color={light.sky} />
              <Text style={styles.message}>{notice}</Text>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: light.stage },
  web: { flex: 1, backgroundColor: light.stage },
  // Keeps later native overlays, including the countdown, painted above the WebView on Android.
  webLayer: { opacity: 0.99 },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    padding: 28,
    backgroundColor: "rgba(255,252,242,0.9)",
  },
  // Current page with small arrows, bottom right of the score just above the playback bar's timer.
  pageBar: {
    position: "absolute",
    right: 8,
    bottom: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  pageChip: {
    minWidth: 22,
    height: 20,
    paddingHorizontal: 7,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(15,23,42,0.55)",
  },
  pageArrow: { paddingHorizontal: 6 },
  pageOff: { opacity: 0.35 },
  pageArrowText: {
    fontFamily: fonts.semibold,
    color: "#f8fafc",
    fontSize: 15,
    lineHeight: 17,
  },
  pageText: {
    fontFamily: fonts.semibold,
    color: "#f8fafc",
    fontSize: 11,
    lineHeight: 14,
  },
  message: {
    fontFamily: fonts.medium,
    color: light.ink,
    textAlign: "center",
    fontSize: 15,
    lineHeight: 21,
  },
});
