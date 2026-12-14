import * as NavigationBar from "expo-navigation-bar";
import { useEffect } from "react";
import { AppState, Dimensions, Platform } from "react-native";

/**
 * Android system navigation bar: hidden, a swipe from the edge shows it for a
 * moment over the app (sticky immersive). The `expo-navigation-bar` plugin in
 * app.json hides it and sets the swipe behaviour natively when the activity
 * starts; that native path also works with edge-to-edge, where the JS
 * `setBehaviorAsync` is unsupported (SDK 54). Android can bring the bar back
 * after the app returns to the foreground or the screen rotates, so it is
 * hidden again then. Safe-area insets keep working; with the bar hidden its
 * inset is simply 0.
 */
export function hideNavigationBar() {
  if (Platform.OS !== "android") return;
  NavigationBar.setVisibilityAsync("hidden").catch(() => undefined);
}

export function useHiddenNavigationBar() {
  useEffect(() => {
    if (Platform.OS !== "android") return;
    hideNavigationBar();
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") hideNavigationBar();
    });
    const screen = Dimensions.addEventListener("change", hideNavigationBar);
    return () => {
      app.remove();
      screen.remove();
    };
  }, []);
}