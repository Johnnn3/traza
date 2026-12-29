"use client";
import { useSyncExternalStore } from "react";

const noop = () => () => {};
/** UTC on the server and during hydration, then the visitor's own time zone. */
export function Time({ at, dateOnly }: { at: Date | string; dateOnly?: boolean }) {
  const local = useSyncExternalStore(noop, () => true, () => false);
  const date = new Date(at);
  const text = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    ...(dateOnly ? { timeZone: "UTC" } : { hour: "numeric", minute: "2-digit", ...(local ? {} : { timeZone: "UTC" }) }),
  }).format(date);
  return <time dateTime={date.toISOString()}>{text}</time>;
}
