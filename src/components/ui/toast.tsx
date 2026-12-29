"use client";
import { CircleAlert, CircleCheck, X } from "lucide-react";
import { Toast as T } from "radix-ui";
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";

type Item = { id: number; title: string; tone: "good" | "bad" };
const Context = createContext<(title: string, tone?: Item["tone"]) => void>(() => {});
export const useToast = () => useContext(Context);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Item[]>([]);
  const next = useRef(0);
  const push = useCallback((title: string, tone: Item["tone"] = "good") => {
    const id = next.current++;
    setItems((list) => [...list.slice(-2), { id, title, tone }]);
  }, []);
  return (
    <Context.Provider value={push}>
      <T.Provider swipeDirection="down" duration={5000}>
        {children}
        {items.map((t) => (
          <T.Root
            key={t.id}
            onOpenChange={(open) => !open && setItems((list) => list.filter((i) => i.id !== t.id))}
            className="flex items-center gap-3 rounded-xl border bg-surface py-3 pr-2 pl-4 shadow-float [animation:toast-in_.2s_ease-out]"
          >
            {t.tone === "good" ? <CircleCheck className="size-4.5 shrink-0 text-good" aria-hidden /> : <CircleAlert className="size-4.5 shrink-0 text-bad" aria-hidden />}
            <T.Title className="flex-1 text-sm font-medium">{t.title}</T.Title>
            <T.Close className="grid size-8 place-items-center rounded-control text-ink-3 hover:bg-sunken" aria-label="Dismiss"><X className="size-4" aria-hidden /></T.Close>
          </T.Root>
        ))}
        <T.Viewport className="fixed inset-x-4 bottom-20 z-[60] flex flex-col gap-2 outline-none sm:inset-x-auto sm:right-6 sm:bottom-6 sm:w-90" />
      </T.Provider>
    </Context.Provider>
  );
}
