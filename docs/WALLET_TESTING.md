# Wallet testing

What happened when real wallets signed in to TRAZA, what that uncovered, and what still needs a person with a wallet.

- **Phantom and Solflare both sign in.** After the fixes below, all 18 attempts worked: 8 with Phantom and 10 with Solflare.
- **Five problems were found and fixed.** The worst made Phantom refuse most sign-ins.
- **Not tested:** phones, hardware wallets, and changing accounts in Phantom. We make no claim about them.

## How it was tested

On 31 December 2026, with Phantom 26.49.0 and Solflare 2.46.1 from the Chrome Web Store, against a production build with Live switched on, at `localhost`.

The browser was Chrome for Testing 161, running without a visible window. The wallets were new and empty, and no recovery phrase was shown or kept. Only signing in was tested: no transaction was signed and nothing was traded.

The automated tests use a simulated wallet, so they couldn't have found the Phantom problem.

## Results

| Check | Phantom | Solflare |
| --- | --- | --- |
| Offered on the sign-in page | Yes | Yes |
| Connecting, then signing the message | 8 of 8 | 10 of 10 |
| Message shown in full before signing | Yes, as "Sign In" | Yes, but see [below](#solflares-warning) |
| Declining to connect or to sign | Explained, and nothing happens | Same |
| Session cookie hidden from scripts | Yes | Yes |
| Old cookie after signing out | Refused | Refused |
| Changing account while TRAZA is open | **Not tested** | Signed out in 1.7 seconds, with the reason |
| Changing account while TRAZA is closed | **Not tested** | Signed out 3.5 seconds after opening it |
| Signing in with the second account | **Not tested** | Asks to connect, then opens its own workspace |
| Removing TRAZA in the wallet while it's open | Signed out in 1.3 seconds | Signed out in 0.6 seconds |
| Removing TRAZA in the wallet while it's closed | Stays signed in | Stays signed in |
| Locking the wallet, or reloading while it's locked | Stays signed in, and no window opens | Same |
| Signing in from a locked wallet | Asks for the password, then works | Same |
| Session ended by the server | Next click returns to sign-in | Same |

**Why Phantom's accounts weren't tested.** Phantom couldn't add a second account without its own online service, which refused our windowless browser. We didn't try to get around that.

### Solflare's warning

Solflare put "Security check failed" above the message, blamed a server error, and wanted a box ticked before signing. Its online service had refused our browser for too many requests. We don't know what an ordinary visitor sees, so check this on the public address.

## What it uncovered

| Problem | Fix |
| --- | --- |
| Phantom refused about two sign-ins in three. The one-time code in the message could contain `-` or `_`, and the Sign In With Solana format allows only letters and digits | The code uses only the digits 0 to 9 and letters a to f, and carries 160 random bits |
| Until the page had loaded, everyone was told that no wallet was found and to install one | It says "Looking for your wallet…" until it has looked |
| Someone whose session had ended was sent to sign in without a reason | The page says the session ended |
| Solflare can report a refusal without having opened a window, and TRAZA said the person had declined | The message says what the wallet reported, and what to do if no request appeared |
| A production install left out two packages that the worker and the migration need | They now install with the app |

The last one turned up while preparing the production build.

## A limit we accept

**Removing TRAZA inside a wallet doesn't end a session while TRAZA is closed.** When the page opens again, the wallet's answer can be the same as when it is only locked. Signing people out on that answer would end the session every time a wallet locks itself.

The session then lasts until the person signs out, or 24 hours. It can't move money: Live trading and cards aren't connected yet, and a sale will need a new signature from the wallet. Before TRAZA ever shows a card number, it should ask for a fresh signature too.

## Still to do by hand

Use an account with nothing in it. TRAZA never asks for a recovery phrase, so don't type one anywhere outside your wallet.

To try it on your computer, set `ENABLED_ENVIRONMENTS=demo,live` in `.env`, run `npm run build` and `npm start`, then open http://localhost:3000.

| Where | Do this | Expect |
| --- | --- | --- |
| Your usual browser, Phantom | Sign in, then change account in Phantom | Signed out within a few seconds, with the reason |
| | Sign in, close TRAZA, change account, open TRAZA | The same, shortly after it opens |
| Your usual browser, Solflare | Sign in | Note whether the warning appears |
| Both wallets in one browser | Sign in with each in turn | Both are offered, and each has its own workspace |
| iPhone and Android, inside Phantom's and Solflare's own browsers | Open the public address and sign in | It works. This needs HTTPS, so it can't be tried on `localhost` |
| Ledger, through each wallet | Sign in | Unknown. A refusal should be explained. **Until one succeeds, don't say that hardware wallets are supported** |
