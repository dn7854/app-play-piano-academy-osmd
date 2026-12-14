import "react-native-gesture-handler";
import { Outfit_400Regular, Outfit_500Medium, Outfit_600SemiBold, Outfit_700Bold, useFonts } from "@expo-google-fonts/outfit";
import { Stack } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { useEffect } from "react";
import { Platform } from "react-native";
import { StatusBar } from "expo-status-bar";
import { installDiagnostics } from "../src/lib/diagnostics";
import { useHiddenNavigationBar } from "../src/lib/navigationBar";
import { PurchasesProvider } from "../src/purchases";

installDiagnostics();
SplashScreen.preventAutoHideAsync().catch(() => undefined);

export default function RootLayout() {
  const [loaded] = useFonts({
    Outfit_400Regular,
    Outfit_500Medium,
    Outfit_600SemiBold,
    Outfit_700Bold,
  });
  useHiddenNavigationBar();

  useEffect(() => {
    if (loaded) void SplashScreen.hideAsync();
  }, [loaded]);

  if (!loaded) return null;

  return (
    <PurchasesProvider>
      <StatusBar style="light" hidden={Platform.OS === "android"} />
      <Stack screenOptions={{ headerShown: false, animation: "fade" }} />
    </PurchasesProvider>
  );
}
