import "dotenv/config";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import bs58 from "bs58";
import { chromium, type Browser, type Page } from "playwright-core";

/**
 * Drives the running app in an installed Chrome or Edge.
 *   npm run build && npm start   (in another terminal)
 *   npm run test:e2e [-- --shots <folder>]
 * Wallet sign-in needs Live, which is off by default. To check it too, start a
 * second server with ENABLED_ENVIRONMENTS=demo,live and its own APP_URL and
 * PORT, and put its address in E2E_LIVE_URL.
 */
const BASE = process.env.APP_URL ?? "http://localhost:3000";
const LIVE = process.env.E2E_LIVE_URL;
const shotsArg = process.argv.indexOf("--shots");
const shots = shotsArg > 0 ? process.argv[shotsArg + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });

const problems: string[] = [];
const passed: string[] = [];
const check = (name: string, ok: boolean) => (ok ? passed : problems).push(name);

function watch(page: Page, name: string, expected: RegExp = /$^/) {
  page.on("console", (m) => m.type() === "error" && !expected.test(m.text()) && problems.push(`${name}: console error: ${m.text().slice(0, 300)}`));
  page.on("pageerror", (e) => problems.push(`${name}: page error: ${e.message.slice(0, 300)}`));
}
const shot = async (page: Page, name: string) => {
  if (!shots) return;
  await page.emulateMedia({ reducedMotion: "reduce" }); // Entrance animations end at once.
  await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
  await page.emulateMedia({ reducedMotion: null });
};
const heading = (page: Page, name: string | RegExp) => page.getByRole("heading", { name }).first().waitFor();

async function demoJourney(browser: Browser) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 850 } })).newPage();
  watch(page, "journey", /410|404/);
  await page.goto(`${BASE}/dashboard`);
  check("protected page redirects to sign-in", page.url().endsWith("/sign-in"));
  await page.getByRole("button", { name: "Start from zero" }).click();
  await heading(page, "Your first Money Trail starts with a sale");
  const steps = ["Sell a token", "Add funds to your card", "Make a purchase", "Create a receipt"];
  const listed = await Promise.all(steps.map((name) => page.getByRole("heading", { name }).isVisible()));
  check("a new dashboard shows the steps ahead, not zeros", listed.every(Boolean) && !(await page.locator("main").innerText()).includes("$"));
  await shot(page, "01-empty");

  await page.getByRole("link", { name: "Go to Trade" }).click();
  await page.getByRole("button", { name: /^SOL/ }).click();
  await page.getByRole("button", { name: "Review sale" }).click();
  check("empty amount is explained", await page.getByText("Enter an amount.").isVisible());
  await page.getByLabel("Amount to sell").fill("1.5");
  await shot(page, "02-trade");
  await page.getByRole("button", { name: "Review sale" }).click();
  await heading(page, "Review sale");
  await shot(page, "03-review-sale");
  await page.getByRole("button", { name: "Confirm demo sale" }).click();
  await heading(page, "Sale complete");
  await page.getByText("Step 2 of 4").waitFor();
  await shot(page, "04-sale-done");

  await page.getByRole("dialog").getByRole("link", { name: "Add funds to card" }).click();
  await page.getByLabel("Amount to add to your card").fill("100");
  await page.getByRole("button", { name: "Review funding" }).click();
  await heading(page, "Review card funding");
  await shot(page, "05-review-funding");
  await page.getByRole("button", { name: "Confirm demo funding" }).click();
  await heading(page, "$100.00 added to your card");
  await page.getByText("Step 3 of 4").waitFor();
  await shot(page, "05-funded");
  await page.getByRole("link", { name: "Go to card" }).click();

  await page.getByLabel("Merchant").selectOption("harbor");
  await page.getByRole("button", { name: "Simulate purchase" }).click();
  await heading(page, "Sample purchase approved");
  await page.getByText("Step 4 of 4").waitFor();
  check("progress follows the sale, the funding and the purchase", true);
  await page.getByRole("link", { name: "View purchase" }).click();
  await page.getByRole("button", { name: "Simulate refund" }).click();
  await page.getByLabel("Amount").fill("20");
  await page.getByRole("button", { name: "Record refund" }).click();
  await page.getByText("$20.00 restored").waitFor();
  check("refund lowers the attributed amount", await page.getByText("$66.00").first().isVisible());
  await shot(page, "06-purchase");

  await page.getByRole("link", { name: "Open Money Trail" }).click();
  await heading(page, "How this purchase connects");
  await shot(page, "07-trail");
  await page.getByRole("button", { name: "Create receipt" }).click();
  await heading(page, "Only you can see this");
  await page.getByRole("switch", { name: /Full wallet address/ }).click();
  await heading(page, "Share your full wallet address?");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Publish receipt" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Publish receipt" }).click();
  await heading(page, "This receipt is public");
  await shot(page, "08-receipt-studio");
  const url = (await page.getByText(/\/r\/[\w-]{22}$/).textContent())!.trim();

  const visitor = await (await browser.newContext({ viewport: { width: 1280, height: 850 } })).newPage();
  watch(visitor, "visitor", /404/);
  const response = await visitor.goto(url);
  check("visitor can open the public receipt", response!.status() === 200 && (await visitor.getByRole("heading", { name: "Harbor & Pine Outfitters" }).isVisible()));
  check("page source has no wallet or signature", !/Demo[1-9A-HJ-NP-Za-km-z]{40,}|SAMPLE-/.test(await visitor.content()));
  await shot(visitor, "09-public-receipt");
  const image = await visitor.request.get(await visitor.locator('meta[property="og:image"]').getAttribute("content").then((v) => v!));
  check("share image renders", image.status() === 200 && image.headers()["content-type"] === "image/png");
  if (shots) (await import("node:fs")).writeFileSync(path.join(shots, "10-share-image.png"), await image.body());

  await page.getByRole("button", { name: "Take down" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Take down" }).click();
  await heading(page, "This receipt was taken down");
  await visitor.reload();
  check("receipt is gone right after take-down", await visitor.getByRole("heading", { name: "This receipt isn't available" }).isVisible());
  check("share image is gone too", (await visitor.request.get(`${url}/opengraph-image`)).status() === 404);

  await page.goto(`${BASE}/dashboard`);
  await page.getByRole("link", { name: "Sold SOL" }).waitFor();
  check("records survive a reload", true);
  check("progress steps aside once there is a receipt", (await page.getByLabel("Your first Money Trail").count()) === 0);
  await page.goto(`${BASE}/trail/00000000-0000-4000-8000-000000000000`);
  await heading(page, "We couldn't find that page");

  // A cookie whose session is over, as after a day away.
  const mine = page.context();
  await mine.addCookies((await mine.cookies()).map((c) => (c.name.endsWith("traza_session") ? { ...c, value: "over" } : c)));
  await page.goto(`${BASE}/dashboard`);
  check("a session that ended says so", await page.getByText("Your session ended").isVisible());
}

/** What reconciliation looks like to someone using the demo. */
async function reconciliation(browser: Browser) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 850 } })).newPage();
  watch(page, "reconciliation");
  await page.goto(`${BASE}/sign-in`);
  check("a demo-only server offers no wallet sign-in", LIVE === BASE || (await page.getByRole("heading", { name: "Sign in with a Solana wallet" }).count()) === 0);
  await page.getByRole("button", { name: "Open with activity" }).click();
  await heading(page, "Your Money Trail");
  const strip = page.getByLabel("Wallet balance check");
  await strip.getByText("haven't used yet").waitFor();
  const before = await strip.innerText();
  await page.goto(`${BASE}/settings`);
  await page.getByRole("button", { name: "Simulate a transfer out" }).click();
  await page.getByLabel("Amount").fill("20");
  await page.getByRole("button", { name: "Send sample USDC" }).click();
  await page.getByText("Transfer sent, and noticed by the balance check").first().waitFor();
  await page.goto(`${BASE}/dashboard`);
  check("a transfer out lowers the confirmed proceeds", (await strip.innerText()) !== before && (await page.getByText("Left the wallet").count()) > 0);
  await shot(page, "14-after-transfer");
  await page.goto(`${BASE}/trail`);
  await page.getByRole("tab", { name: "Ledger" }).click();
  await shot(page, "15-ledger-after-transfer");
  await page.getByRole("tab", { name: "Trails" }).click();
  await page.getByRole("link", { name: "Adunni Fabrics" }).click();
  await heading(page, "Adunni Fabrics");
  check("an unpriced purchase offers no receipt", (await page.getByRole("button", { name: "Create receipt" }).count()) === 0);
  await shot(page, "16-unpriced-trail");
  await page.goto(`${BASE}/card`);
  await page.getByRole("link", { name: "Adunni Fabrics" }).first().click();
  await page.getByRole("button", { name: "Simulate USD figure" }).click();
  await shot(page, "17-price-dialog");
  await page.getByRole("button", { name: "Supply figure" }).click();
  await page.getByText("USD figure recorded").first().waitFor();
  await page.getByText("Fully attributed").first().waitFor();
  check("a late USD figure completes the attribution", true);
  await shot(page, "18-priced-purchase");
}

async function walletSignIn(browser: Browser, base: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = [...publicKey.export({ format: "der", type: "spki" }).subarray(-32)];
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
  await context.addInitScript("globalThis.__name = (f) => f"); // helper that tsx adds to compiled functions
  await context.exposeFunction("__sign", (message: number[]) => [...sign(null, Buffer.from(message), privateKey)]);
  await context.addInitScript(
    ({ address, raw }) => {
      const account = { address, publicKey: new Uint8Array(raw), chains: ["solana:mainnet"], features: ["solana:signMessage"] };
      const w = window as unknown as { __sign: (m: number[]) => Promise<number[]>; __reject?: boolean; __disconnect?: () => void };
      const wallet = {
        version: "1.0.0",
        name: "Test Wallet",
        icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
        chains: ["solana:mainnet"],
        accounts: [account] as unknown[],
        features: {
          "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
          "standard:events": { version: "1.0.0", on: (_: string, cb: (c: object) => void) => { w.__disconnect = () => { wallet.accounts = []; cb({ accounts: [] }); }; return () => {}; } },
          "solana:signMessage": {
            version: "1.0.0",
            signMessage: async ({ message }: { message: Uint8Array }) => {
              if (w.__reject) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
              // Phantom checks a sign-in message against the standard, which allows only letters and digits here.
              if (!/\nNonce: [a-zA-Z0-9]{8,}\n/.test(new TextDecoder().decode(message))) throw Object.assign(new Error("Invalid formatting"), { code: -32000 });
              return [{ signedMessage: message, signature: new Uint8Array(await w.__sign([...message])) }];
            },
          },
        },
      };
      const register = ({ register }: { register: (w: object) => void }) => register(wallet);
      window.addEventListener("wallet-standard:app-ready", (e) => register((e as CustomEvent).detail));
      window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
    },
    { address: bs58.encode(Uint8Array.from(raw)), raw },
  );
  const page = await context.newPage();
  watch(page, "wallet");
  const sent = await (await page.request.get(`${base}/sign-in`)).text();
  check("sign-in doesn't say a wallet is missing before it has looked", sent.includes("Looking for your wallet") && !sent.includes("No Solana wallet found"));
  // Someone who began in the demo can still get to their own wallet.
  await page.goto(`${base}/sign-in`);
  await page.getByRole("button", { name: "Start from zero" }).click();
  await heading(page, "Welcome to TRAZA");
  await page.getByRole("button", { name: /^Environment/ }).click();
  await page.getByRole("menuitem", { name: /^Live/ }).click();
  await page.getByText("ends this demo").waitFor();
  await shot(page, "11-demo-to-wallet");
  await page.getByRole("link", { name: "Back to the demo" }).click();
  await heading(page, "Welcome to TRAZA");
  await page.goto(`${base}/sign-in?wallet=1`);
  await page.evaluate(() => ((window as never as { __reject: boolean }).__reject = true));
  await page.getByRole("button", { name: "Test Wallet" }).click();
  await page.getByText("says the request was declined. Nothing was signed").waitFor();
  await shot(page, "11-sign-in-declined");
  await page.evaluate(() => ((window as never as { __reject: boolean }).__reject = false));
  await page.getByRole("button", { name: "Test Wallet" }).click();
  await page.getByText("Trading and cards aren't connected yet").waitFor();
  check("wallet signs in to an empty live workspace with no made-up figures", !(await page.locator("main").innerText()).includes("$") && (await page.getByText("Sample", { exact: true }).count()) === 0);
  await shot(page, "12-live-dashboard");
  await page.getByRole("link", { name: "Trade", exact: true }).first().click();
  await heading(page, "Trading isn't available yet");
  await shot(page, "13-live-trade");
  await page.getByRole("link", { name: "Back to Overview" }).click();
  await heading(page, "Live isn't fully set up yet");
  const demo = page.getByRole("button", { name: "Try it in the demo" });
  for (const route of ["card", "card/fund", "receipts", "trail"]) {
    await page.goto(`${base}/${route}`);
    await demo.waitFor();
    check(`live ${route} sends nobody to a page that can't help them`, (await page.locator("main").getByRole("link", { name: /Trade|Sell/ }).count()) === 0);
  }
  await demo.click();
  await page.getByText("You're in the demo").first().waitFor();
  await page.getByRole("button", { name: /^Environment/ }).click();
  await page.getByRole("menuitemradio", { name: /^Live/ }).click();
  await heading(page, "Live isn't fully set up yet");
  check("the demo and live are one step apart", true);
  await page.evaluate(() => (window as never as { __disconnect: () => void }).__disconnect());
  await page.getByText("Your wallet disconnected or changed accounts").waitFor();
  check("wallet disconnect signs out", page.url().includes("disconnected=1"));
}

async function sweep(browser: Browser, width: number, theme: "light" | "dark") {
  const context = await browser.newContext({ viewport: { width, height: 850 } });
  await context.addInitScript((t) => localStorage.setItem("theme", t), theme);
  const page = await context.newPage();
  const tag = `${width}-${theme}`;
  watch(page, tag);
  await page.goto(`${BASE}/sign-in`);
  await shot(page, `${tag}-sign-in`);
  await page.getByRole("button", { name: "Open with activity" }).click();
  await heading(page, "Your Money Trail");
  const visit = async (route: string, name: string) => {
    if (route) await page.goto(`${BASE}${route}`);
    await page.locator("main h1").waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(`${tag} ${name} fits the screen${overflow > 0 ? ` (over by ${overflow}px)` : ""}`, overflow <= 0);
    await shot(page, `${tag}-${name}`);
  };
  await visit("", "dashboard");
  // Every stage has to be on screen, with its text inside the panel.
  const chart = await page.locator("figure").first().evaluate((figure) => {
    const panel = figure.getBoundingClientRect();
    const seen = [...figure.querySelectorAll<HTMLElement>(":scope > :not(.sr-only) *")].filter((e) => e.getClientRects().length && e.childElementCount === 0 && e.textContent);
    return { text: seen.map((e) => e.textContent!.trim()), outside: seen.filter((e) => e.getBoundingClientRect().right > Math.min(panel.right, innerWidth) + 1).map((e) => e.textContent!.trim()) };
  });
  const stages = ["Tokens you sold", "USDC you received", "Where it went", "Your card"];
  check(`${tag} Money Trail shows every stage${chart.outside.length ? ` (cut off: ${chart.outside.join(", ")})` : ""}`, stages.every((s) => chart.text.includes(s)) && chart.outside.length === 0);

  await page.goto(`${BASE}/trade`);
  const picker = page.getByRole("button", { name: /^Token to sell/ });
  const beside = width >= 1024;
  if (!beside) await picker.click();
  const tokens = (beside ? page.locator("main") : page.getByRole("dialog")).getByRole("listitem").getByRole("button");
  await tokens.first().waitFor();
  const rows = await tokens.evaluateAll((all) => all.map((b) => (b as HTMLElement).innerText));
  check(`${tag} token list shows a price for all ${rows.length} tokens`, rows.length > 1 && rows.every((r) => /\$\d|No price available/.test(r.split("\n").slice(2).join(" "))));
  await shot(page, `${tag}-token-list`);
  const symbol = rows[1]!.split("\n")[0]!;
  await tokens.nth(1).click();
  if (!beside) check(`${tag} choosing a token returns to the form`, (await page.getByRole("dialog").count()) === 0 && (await picker.innerText()).startsWith(symbol));
  await page.getByLabel("Amount to sell").fill("1");
  check(`${tag} form follows the chosen token`, await page.getByText(new RegExp(`You hold [\\d,.]+ ${symbol}$`)).isVisible());
  for (const r of ["trade", "card", "card/fund", "trail", "receipts", "settings"]) await visit(`/${r}`, r.replace("/", "-"));
  await page.goto(`${BASE}/trail`);
  await page.getByRole("tab", { name: "Sale proceeds" }).click();
  await shot(page, `${tag}-lots`);
  await page.getByRole("tab", { name: "Ledger" }).click();
  await shot(page, `${tag}-ledger`);
  await page.getByRole("tab", { name: "Trails" }).click();
  await page.getByRole("link", { name: "Lumen Audio" }).click();
  await heading(page, "How this purchase connects");
  await visit("", "trail-detail");
  await page.getByRole("button", { name: "Create receipt" }).click();
  await heading(page, "Only you can see this");
  await visit("", "receipt");
}

async function launch() {
  for (const channel of ["chrome", "msedge"]) {
    const browser = await chromium.launch({ channel }).catch(() => undefined);
    if (browser) return browser;
  }
  throw new Error("Install Google Chrome or Microsoft Edge to run the browser checks.");
}
const runs: Record<string, (browser: Browser) => Promise<void>> = {
  demoJourney,
  reconciliation,
  ...(LIVE ? { walletSignIn: (b) => walletSignIn(b, LIVE) } : {}),
  desktop: (b) => sweep(b, 1280, "light"),
  tablet: (b) => sweep(b, 820, "light"),
  mobile: (b) => sweep(b, 375, "dark"),
};
// Two at a time, each in a browser of its own that is closed afterwards, to keep memory use low.
const queue = Object.entries(runs);
const work = async () => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [name, run] = next;
    const browser = await launch();
    await run(browser).catch((e) => problems.push(`${name}: ${String(e.message).slice(0, 500)}`));
    await browser.close();
  }
};
await Promise.all([work(), work()]);
console.log(`${passed.length} checks passed${LIVE ? "" : ". Wallet sign-in wasn't checked, because E2E_LIVE_URL isn't set."}`);
if (problems.length) {
  console.error(`${problems.length} problems:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
