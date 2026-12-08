# MyShopSwift mobile app

Expo / React Native client in `mobile/`; it uses the existing Express API, PostgreSQL catalogue and customer records, Stripe Checkout, rewards ledger, email verification, and order lifecycle. It does not create a second catalogue or payment implementation.

## Local development

1. Install Node.js 20+ and dependencies with `npm install` in this directory.
2. Copy `.env.example` to `.env` and set `EXPO_PUBLIC_API_BASE_URL` to a reachable HTTPS API URL. For a physical device, use a deployed host or the computer's LAN address rather than `localhost`.
3. Start Expo with `npm start`, then open the QR code in Expo Go or build a development client.

The API already returns a session token from registration and login. The app stores it with iOS Keychain / Android Keystore through `expo-secure-store` and sends it as a Bearer token. The server's existing `attachUser` middleware accepts that header while web clients continue to use cookies.

Card orders use the existing hosted Stripe Checkout URL in an Expo browser auth session. The API receives `platform: "mobile"`, returning to `myshopswift://payment-result`. On return, the app posts the order and Stripe session IDs to `/api/orders/:id/confirm-card-payment`; the server retrieves the Stripe session, and only a Stripe-verified paid session confirms the order. A cancel return leaves the order awaiting payment. Stripe secrets and webhook credentials remain server-only.

## Build / publish

`app.json` sets the `myshopswift` URL scheme, iOS bundle ID, Android application ID, and SecureStore plugin. Replace the placeholder identifiers with registered store identifiers before release. Configure Apple signing, Google Play signing, store artwork, privacy disclosures, and production API URL; then build with EAS Build (`eas build --platform ios` and `eas build --platform android`). Supply final app icon and splash artwork when approved brand exports are available. Test payment returns and email-link handling on physical devices with Stripe test mode before submission.

## Verification

Run `npm test` for mobile business-rule tests and `npm run typecheck` for TypeScript checks. COD is excluded from the mobile checkout controls; the existing API allowlist accepts only `card` and `points` and rejects `cod`.

## Back navigation

The app has one navigation system — the screen shown by `App.tsx` plus the bottom tab bar — and `src/navStack.ts` adds a history stack to it (pure TypeScript, unit-tested). The visible Back button (`src/BackButton.tsx`, a reusable chevron with a 48dp touch target) and Android's hardware Back both call the same `goBack()`, so they always agree.

- Back returns to the screen the customer actually came from. Category, search text, sort, basket and checkout fields live in `App.tsx` state, so they are kept; the list's scroll offset is saved when leaving and restored on return; the catalogue is not reloaded.
- Navigating to a screen already in the history returns to it rather than stacking a copy, and identical rapid taps are ignored, so there are no loops or double navigations.
- The button appears on drill-down screens (product, checkout, a basket opened from the header, rewards, clubcard, order history from Account…), not on primary tab screens reached from the tab bar. Hardware Back still walks the same history there.
- With no history Back falls back to Home; on Home the first hardware Back shows "Press back again to exit". Sign-out, finishing an order and returning from payment start a fresh history, so Back never re-enters a completed checkout.
- The chevron colour is a prop (`<BackButton color="#fff" />`) — it is navy on the current light header.

`npm test` includes `tests/navigation.test.js` (history rules, 20,000-step fuzz test) and `tests/app-navigation.test.js`, which runs the real `App.tsx` in a small headless harness (`tests/helpers/app-harness.js`) and taps through the flows. The harness proves navigation *logic*; native rendering, touch feedback and the hardware button itself still need a check on a real iOS and Android device.

## Shopping Assistant

The in-app assistant is a thin client for the **same server-side assistant the website uses** — `POST /api/ai-assistant` (chat) and `GET /api/ai-assistant/status` (is it enabled). There is no AI code, provider SDK, prompt, product search or API key in the app: OpenAI credentials stay in the server's `.env` (`OPENAI_API_KEY`), and any improvement made to `ai-assistant/` on the server reaches the website and the app together.

- **Conversation:** the server is stateless, exactly as for the website — the app keeps the chat in memory (`src/useAssistant.ts`, held in `App.tsx` so opening a product and pressing Back never loses it) and sends the last 10 turns, including which product cards were shown, so follow-ups like "something cheaper" work. It is cleared by *New chat*, on sign-out, and when a different customer signs in. Conversations are not stored on the server or on the device.
- **Customers and guests:** guests can chat. A signed-in customer's existing session token is sent as the usual `Authorization: Bearer` header (the server uses it for rate limiting); an expired token simply makes the server treat the customer as a guest, so chat keeps working.
- **Cards and basket:** cards are drawn from the product records the server returns (database name, price, old price, stock). *View* opens the existing product screen; *Add to basket* and any server-confirmed `cartActions` go through the app's one existing basket with the same checks as the website (stock, brand, quantity 1–50, merging identical lines). Prices are always taken from the app's own catalogue.
- **Reliability:** 45-second timeout, offline/timeout/busy/limit messages with *Try again* (not offered for requests that can't succeed), duplicate sends blocked, stale replies after *New chat* ignored, the entry points hide only when the server reports the assistant disabled.
- **Configuration:** none new. The app already needs `EXPO_PUBLIC_API_BASE_URL` (use `https://` in production); the server needs `OPENAI_API_KEY` as before.

Tests: `tests/assistant.test.js` (client rules, plus a contract test that runs the **real** `ai-assistant/` backend against `data/products.json` with a scripted model) and `tests/assistant-app.test.js` (drives the real `App.tsx` chat UI against a scripted backend). Native look and feel, keyboard behaviour and a live OpenAI call need checking on a device.
