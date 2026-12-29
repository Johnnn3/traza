import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { headers } from "next/headers";
import { ThemeProvider } from "next-themes";
import type { ReactNode } from "react";
import { ToastProvider } from "@/components/ui/toast";
import { config } from "@/server/config";
import "./globals.css";

const hanken = localFont({ src: "../assets/fonts/hanken-grotesk-latin-wght-normal.woff2", variable: "--font-hanken", weight: "100 900", display: "swap" });

export const generateMetadata = (): Metadata => ({
  metadataBase: new URL(config().origin),
  title: { default: "TRAZA", template: "%s · TRAZA" },
  description: "Every spend has a story. TRAZA connects Solana token sales to card purchases.",
});
export const viewport: Viewport = {
  themeColor: [{ media: "(prefers-color-scheme: light)", color: "#f3f5f4" }, { media: "(prefers-color-scheme: dark)", color: "#0c1412" }],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="en" className={hanken.variable} suppressHydrationWarning>
      <body className="font-sans">
        <ThemeProvider attribute="class" defaultTheme="light" enableSystem disableTransitionOnChange nonce={nonce}>
          <ToastProvider>{children}</ToastProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
