import { pageContainScaleJs } from "../lib/embedScale";

/** Zoom limits, the same range as the Score zoom slider. 100% (fit) is the smallest zoom. */
export const PINCH_ZOOM_MIN = 1;
export const PINCH_ZOOM_MAX = 3;
/**
 * While two fingers are down, pinching in may shrink the page a little under 100%
 * (down to this), like Acrobat. On release it snaps back to 100%.
 */
export const PINCH_ZOOM_UNDERSHOOT = 0.85;

export function clampPinchZoom(zoom: number) {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(PINCH_ZOOM_MAX, Math.max(PINCH_ZOOM_MIN, zoom));
}

/** App-only commands for this patch. The embed ignores types it does not know. */
export type AppScoreCommand =
  | { type: "d8rCursor"; hidden: boolean }
  | { type: "d8rSync" }
  | { type: "d8rFit" }
  | { type: "d8rTurn"; dir: -1 | 1 };

export function appScoreCommandScript(command: AppScoreCommand) {
  return `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(command)} })); true;`;
}

/** Messages this patch posts to the app, next to the embed's own protocol. */
export type AppScoreEvent = { kind: "page"; page: number; count: number } | { kind: "zoom"; zoom: number };

export function parseAppScoreEvent(data: string): AppScoreEvent | null {
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  if (row.type === "d8rPage") {
    const page = typeof row.page === "number" ? Math.round(row.page) : NaN;
    const count = typeof row.count === "number" ? Math.round(row.count) : NaN;
    if (!(count >= 1) || !(page >= 1) || page > count) return null;
    return { kind: "page", page, count };
  }
  if (row.type === "d8rZoom" && typeof row.zoom === "number" && Number.isFinite(row.zoom)) {
    return { kind: "zoom", zoom: clampPinchZoom(row.zoom) };
  }
  return null;
}

/**
 * Runs inside the bundled score page. Every layout fits one A4 page inside
 * the WebView slot, and one finger can drag the page on both axes at once.
 * Two fingers pinch the zoom (reported to the app as `d8rZoom` so the slider
 * follows), the shown page is reported as `d8rPage`, and `d8rCursor` hides the
 * highlight bar. Zoom never rests below 100%: pinching in may go a little under
 * while the fingers are down, then snaps back. `d8rFit` returns to 100%, and
 * `d8rTurn` turns a page for the arrows next to the page badge.
 * The website studio is not involved.
 */
export const APP_SCORE_PATCH = `(function () {
  function boot() {
  if (window.__d8rAppScore) return true;
  if (!document.documentElement) return false;
  window.__d8rAppScore = true;
  ${pageContainScaleJs}
  var NATURAL_W = 1152;
  var NATURAL_H = NATURAL_W * 297 / 210;
  var zoom = 1;
  var fit = "height";

  function post(payload) {
    var bridge = window.ReactNativeWebView;
    if (bridge && bridge.postMessage) bridge.postMessage(JSON.stringify(payload));
  }

  // Highlight bar (OSMD cursor image) hidden by a class, so OSMD can keep moving it.
  var cursorStyle = null;
  function setCursorHidden(hidden) {
    if (!cursorStyle) {
      cursorStyle = document.createElement("style");
      cursorStyle.textContent = "html.d8r-hide-cursor img[id^='cursorImg']{visibility:hidden !important;}";
      (document.head || document.documentElement).appendChild(cursorStyle);
    }
    if (hidden) document.documentElement.classList.add("d8r-hide-cursor");
    else document.documentElement.classList.remove("d8r-hide-cursor");
  }

  // The embed shows one page at a time and hides the others with display: none.
  var lastPage = "";
  function checkPage() {
    var cream = document.querySelector(".osmd-cream");
    if (!cream) return;
    var pages = cream.querySelectorAll("[id^='osmdCanvasPage']");
    var count = 0;
    var current = 0;
    for (var i = 0; i < pages.length; i++) {
      var number = pages[i].id.slice("osmdCanvasPage".length);
      if (!/^[0-9]+$/.test(number)) continue;
      count++;
      if (!current && pages[i].style.display !== "none") current = Number(number);
    }
    if (!count || !current) return;
    var key = current + "/" + count;
    if (key === lastPage) return;
    lastPage = key;
    post({ type: "d8rPage", page: current, count: count });
  }
  var pageFrame = 0;
  function schedulePage() {
    if (pageFrame) return;
    pageFrame = requestAnimationFrame(function () {
      pageFrame = 0;
      checkPage();
    });
  }

  function clampZoom(value) {
    return Math.min(${PINCH_ZOOM_MAX}, Math.max(${PINCH_ZOOM_MIN}, value));
  }

  // Live pinch: may dip a little under 100%.
  function clampLive(value) {
    return Math.min(${PINCH_ZOOM_MAX}, Math.max(${PINCH_ZOOM_UNDERSHOOT}, value));
  }

  // Back to 100% (fit). The app hears it, so the slider and the reset chip follow.
  function fitZoom() {
    if (Math.abs(zoom - 1) < 0.001) return;
    zoom = 1;
    refit();
    post({ type: "d8rZoom", zoom: 1 });
  }

  // Page arrows: the embed turns pages on a horizontal swipe (pointerdown, then
  // pointerup more than 60 px away). Repeat that swipe for it.
  function turnPage(dir) {
    var sheet = nodes();
    if (!sheet) return;
    var rect = sheet.scroller.getBoundingClientRect();
    var y = rect.top + rect.height / 2;
    var from = rect.left + rect.width / 2 + dir * 70;
    var to = rect.left + rect.width / 2 - dir * 70;
    function fire(type, x) {
      var ev;
      try {
        ev = new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", clientX: x, clientY: y, button: 0 });
      } catch (err) {
        ev = document.createEvent("MouseEvents");
        ev.initMouseEvent(type, true, true, window, 0, x, y, x, y, false, false, false, false, 0, null);
      }
      sheet.scroller.dispatchEvent(ev);
    }
    fire("pointerdown", from);
    fire("pointerup", to);
  }

  function currentScale(sheet) {
    var scale = parseFloat(sheet.wrap.style.getPropertyValue("--osmd-scale"));
    if (scale > 0) return scale;
    var width = parseFloat(sheet.wrap.style.width);
    return width > 0 ? width / NATURAL_W : 1;
  }

  // While two fingers are down, the embed's own tap, swipe and pinch handlers
  // must not see the gesture: the first finger is cancelled for them, the
  // second finger and the moves are kept away. Lifting is let through.
  var touchPointers = {};
  var touchCount = 0;
  var firstPointer = null;
  var blocking = false;
  function cancelPointer(target, id) {
    var event;
    try {
      event = new PointerEvent("pointercancel", { bubbles: true, cancelable: false, pointerId: id, pointerType: "touch", isPrimary: true });
    } catch (err) {
      event = document.createEvent("Event");
      event.initEvent("pointercancel", true, false);
    }
    var node = target && target.dispatchEvent ? target : document.body;
    if (node) node.dispatchEvent(event);
  }
  window.addEventListener("pointerdown", function (event) {
    if (event.pointerType !== "touch") return;
    if (!touchPointers[event.pointerId]) {
      touchPointers[event.pointerId] = true;
      touchCount++;
    }
    if (touchCount === 1) {
      firstPointer = event.pointerId;
      blocking = false;
      return;
    }
    if (!blocking) {
      blocking = true;
      cancelPointer(event.target, firstPointer);
    }
    event.stopPropagation();
  }, true);
  window.addEventListener("pointermove", function (event) {
    if (blocking && event.pointerType === "touch") event.stopPropagation();
  }, true);
  function releasePointer(event) {
    if (event.pointerType !== "touch" || !touchPointers[event.pointerId]) return;
    delete touchPointers[event.pointerId];
    touchCount = Math.max(0, touchCount - 1);
    if (touchCount === 0) blocking = false;
  }
  window.addEventListener("pointerup", releasePointer, true);
  window.addEventListener("pointercancel", releasePointer, true);

  function readMessage(data) {
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch (err) { return null; }
    }
    return data && typeof data === "object" ? data : null;
  }

  window.addEventListener("message", function (event) {
    var message = readMessage(event.data);
    if (!message) return;
    if (message.type === "setZoom" && typeof message.zoom === "number" && message.zoom > 0) {
      zoom = clampZoom(message.zoom);
      schedule();
    } else if (message.type === "setLayout") {
      fit = message.layout === "portrait" ? "height" : "width";
      schedule();
    } else if (message.type === "d8rCursor") {
      setCursorHidden(message.hidden === true);
    } else if (message.type === "d8rSync") {
      lastPage = "";
      schedulePage();
    } else if (message.type === "d8rFit") {
      fitZoom();
    } else if (message.type === "d8rTurn" && (message.dir === 1 || message.dir === -1)) {
      turnPage(message.dir);
    }
  });

  function nodes() {
    var cream = document.querySelector(".osmd-cream");
    if (!cream || !cream.parentElement) return null;
    var scroller = cream.closest(".touch-pan-y");
    if (!scroller) return null;
    return { scroller: scroller, stage: cream, wrap: cream.parentElement };
  }

  var frame = 0;
  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(function () {
      frame = 0;
      refit();
    });
  }

  function refit() {
    var sheet = nodes();
    if (!sheet) return;
    var wrapW = parseFloat(sheet.wrap.style.width);
    if (!wrapW) return;
    var availW = sheet.scroller.clientWidth;
    var availH = sheet.scroller.clientHeight;
    var desired = pageContainScale(availW, availH, NATURAL_W, NATURAL_H, zoom, fit);
    if (desired == null) return;
    var nextW = Math.floor(NATURAL_W * desired);
    var nextH = Math.floor(NATURAL_H * desired);
    var curH = parseFloat(sheet.wrap.style.height) || 0;
    if (Math.abs(wrapW - nextW) < 2 && Math.abs(curH - nextH) < 2) return;
    sheet.stage.style.transformOrigin = "top left";
    sheet.stage.style.transform = "scale(" + desired + ")";
    sheet.wrap.style.width = nextW + "px";
    sheet.wrap.style.height = nextH + "px";
    sheet.wrap.style.flexShrink = "0";
    sheet.wrap.style.setProperty("--osmd-scale", String(desired));
  }

  function arm(sheet) {
    if (sheet.scroller.dataset.d8rPan === "1") return;
    sheet.scroller.dataset.d8rPan = "1";
    sheet.scroller.style.touchAction = "none";
    var pan = null;
    sheet.scroller.addEventListener("touchstart", function (event) {
      if (event.touches.length !== 1) {
        // A second finger starts a pinch: the gesture is no longer a one-finger swipe.
        if (pan) pan.pinched = true;
        return;
      }
      var touch = event.touches[0];
      pan = {
        x: touch.clientX,
        y: touch.clientY,
        left: sheet.scroller.scrollLeft,
        top: sheet.scroller.scrollTop,
        moved: false,
        pinched: false,
      };
    }, { passive: true });
    sheet.scroller.addEventListener("touchmove", function (event) {
      if (!pan || event.touches.length !== 1) return;
      var touch = event.touches[0];
      var dx = touch.clientX - pan.x;
      var dy = touch.clientY - pan.y;
      if (Math.hypot(dx, dy) > 4) pan.moved = true;
      if (!pan.moved) return;
      event.preventDefault();
      sheet.scroller.scrollLeft = pan.left - dx;
      sheet.scroller.scrollTop = pan.top - dy;
    }, { passive: false });
    sheet.scroller.addEventListener("touchcancel", function () { pan = null; });
    // One finger lifted. A drag must not reach the embed as a tap. A horizontal
    // flick turns the page: always when the page fits the width (100%), and when
    // zoomed in only if the page is already at the edge in the swipe direction,
    // so a pan across a zoomed page never turns it by accident.
    sheet.scroller.addEventListener("pointerup", function (event) {
      var gesture = pan;
      pan = null;
      if (!gesture || !gesture.moved || gesture.pinched) return;
      var dx = event.clientX - gesture.x;
      var dy = event.clientY - gesture.y;
      var flick = Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5;
      if (flick && canTurn(sheet, gesture, dx)) return;
      event.stopPropagation();
    }, true);
    function canTurn(sheet, gesture, dx) {
      // At 100% a swipe always turns the page, even if the fitted page is a little wider than the slot.
      if (zoom <= 1.001) return true;
      var maxLeft = sheet.scroller.scrollWidth - sheet.scroller.clientWidth;
      if (maxLeft <= 2) return true;
      // Next page: swipe to the left (dx < 0) at the right edge. Previous page: the opposite.
      if (dx < 0) return gesture.left >= maxLeft - 3 && sheet.scroller.scrollLeft >= maxLeft - 3;
      return gesture.left <= 3 && sheet.scroller.scrollLeft <= 3;
    }
    // Pinch: the page scales around the point between the fingers. The app hears
    // the zoom when the fingers lift and keeps the slider in step.
    var pinch = null;
    function between(touches) {
      var a = touches[0];
      var b = touches[1];
      return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2, dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
    }
    sheet.scroller.addEventListener("touchstart", function (event) {
      if (event.touches.length !== 2) return;
      if (pan) pan.pinched = true;
      var mid = between(event.touches);
      var rect = sheet.wrap.getBoundingClientRect();
      var scale = currentScale(sheet);
      pinch = { dist: mid.dist, zoom: zoom, px: (mid.x - rect.left) / scale, py: (mid.y - rect.top) / scale, changed: false };
    }, { passive: true });
    sheet.scroller.addEventListener("touchmove", function (event) {
      if (!pinch || event.touches.length < 2) return;
      event.preventDefault();
      var mid = between(event.touches);
      if (pinch.dist < 8) return;
      var next = clampLive(pinch.zoom * mid.dist / pinch.dist);
      if (Math.abs(next - zoom) < 0.002) return;
      zoom = next;
      pinch.changed = true;
      refit();
      var scale = currentScale(sheet);
      var rect = sheet.wrap.getBoundingClientRect();
      sheet.scroller.scrollLeft += rect.left + pinch.px * scale - mid.x;
      sheet.scroller.scrollTop += rect.top + pinch.py * scale - mid.y;
    }, { passive: false });
    function endPinch(event) {
      if (!pinch || (event.touches && event.touches.length >= 2)) return;
      var changed = pinch.changed;
      pinch = null;
      if (zoom < 1) {
        // Released under 100%: snap back to fit.
        zoom = 1;
        refit();
        post({ type: "d8rZoom", zoom: 1 });
        return;
      }
      if (changed) post({ type: "d8rZoom", zoom: Math.round(zoom * 100) / 100 });
    }
    sheet.scroller.addEventListener("touchend", endPinch);
    sheet.scroller.addEventListener("touchcancel", endPinch);
    sheet.scroller.addEventListener("scroll", schedulePage, { passive: true });
    var pageWatch = new MutationObserver(schedulePage);
    pageWatch.observe(sheet.stage, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
    if (window.ResizeObserver) {
      var observer = new ResizeObserver(function () { schedule(); });
      observer.observe(sheet.scroller);
    }
    var styles = new MutationObserver(function () { schedule(); });
    styles.observe(sheet.wrap, { attributes: true, attributeFilter: ["style"] });
    refit();
    schedulePage();
  }

  function watch() {
    var sheet = nodes();
    if (sheet) arm(sheet);
  }
  watch();
  var waiting = new MutationObserver(watch);
  waiting.observe(document.documentElement, { childList: true, subtree: true });
  return true;
  }
  if (!boot()) document.addEventListener("DOMContentLoaded", boot);
})();`;
