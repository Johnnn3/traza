"use client";
import { useTheme } from "next-themes";
import { useSyncExternalStore } from "react";
import { signOut } from "./shell/topbar";
import { Button } from "./ui/button";
import { Segmented } from "./ui/tabs";

const noop = () => () => {};
export function ThemeSetting() {
  const { theme, setTheme } = useTheme();
  const mounted = useSyncExternalStore(noop, () => true, () => false);
  return <Segmented label="Theme" value={mounted ? (theme ?? "light") : ""} onChange={setTheme} options={[{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }, { value: "system", label: "Match device" }]} />;
}
export const SignOutButton = () => <Button variant="secondary" onClick={() => signOut()}>Sign out</Button>;
