// MyShopSwift mobile — navigation history (pure logic, no React).
//
// One history stack sits over the app's existing "screen" switch, so the visible Back button
// and Android's hardware Back share ONE rule: go to where the customer actually came from,
// restoring that screen's scroll position and (for Product) the product that was open.
//
// NOTE: rebuilt from how App.tsx and tests/assistant-app.test.js use it — the original file
// was not part of the uploaded project. See the audit report.

export type NavEntry = { screen: string; via: 'tab' | 'push'; selected?: any; scrollY?: number };
export type NavState = { stack: NavEntry[] };
export type BackResult =
  | { kind: 'exit' }
  | { kind: 'pop'; state: NavState; target: NavEntry };

export const TAB_SCREENS = ['Home', 'Shop', 'Basket', 'Orders', 'Account'];
export const MAX_STACK = 30;
export const RAPID_BACK_MS = 250;      // a second Back inside this window is a double-tap: ignored
export const EXIT_CONFIRM_MS = 2000;   // press Back again within this window on Home to leave the app

const home = (): NavEntry => ({ screen: 'Home', via: 'tab' });

export const initialNav: NavState = { stack: [home()] };

export const topOf = (n: NavState): NavEntry => n.stack[n.stack.length - 1];

const sameProduct = (a: any, b: any) => (a && a.id) === (b && b.id);

// Opens `screen`. Returns the SAME state object when nothing changes (already showing it),
// so callers can skip a re-render.
export function navigate(
  n: NavState,
  screen: string,
  o: { via?: 'tab' | 'push'; selected?: any; scrollY?: number } = {}
): NavState {
  const via = o.via === 'tab' ? 'tab' : 'push';
  const top = topOf(n);
  if (top.screen === screen && (screen !== 'Product' || sameProduct(top.selected, o.selected))) return n;
  const remembered = n.stack.slice(0, -1).concat({ ...top, scrollY: o.scrollY ?? top.scrollY }); // remember where we left
  if (via === 'tab') {
    // Tabs are top-level places: switching resets history to Home -> tab, so Back from a tab goes Home.
    return { stack: screen === 'Home' ? [home()] : [home(), { screen, via: 'tab' }] };
  }
  const next = remembered.concat({ screen, via: 'push', selected: o.selected });
  return { stack: next.length > MAX_STACK ? [next[0], ...next.slice(next.length - (MAX_STACK - 1))] : next };
}

// Fresh start at `screen` (after sign-out, after an order is placed, ...).
export const resetTo = (screen: string): NavState =>
  ({ stack: screen === 'Home' ? [home()] : [home(), { screen, via: 'tab' }] });

// What Back does. At the root there is nowhere to go: the caller asks the customer to confirm exit.
export function back(n: NavState): BackResult {
  if (n.stack.length <= 1) return { kind: 'exit' };
  const stack = n.stack.slice(0, -1);
  return { kind: 'pop', state: { stack }, target: stack[stack.length - 1] };
}

// The visible Back button appears only on screens the customer pushed onto (product, assistant,
// checkout, ...), not on the tab roots they reached from the tab bar.
export const showsBackButton = (n: NavState): boolean => n.stack.length > 1 && topOf(n).via === 'push';

// Second Back press on the root within the window really exits.
export const confirmsExit = (lastPromptAt: number, now: number): boolean => lastPromptAt > 0 && now - lastPromptAt <= EXIT_CONFIRM_MS;

// A double-tap on Back must not skip a screen.
export const isRapidRepeat = (lastBackAt: number, now: number): boolean => lastBackAt > 0 && now - lastBackAt < RAPID_BACK_MS;

// Scroll position can only be restored once the list is tall enough; give up after a few attempts
// rather than waiting forever for content that never grows.
export const scrollRestoreReady = (y: number, contentHeight: number, viewHeight: number, tries: number): boolean =>
  contentHeight >= y + viewHeight || tries >= 8;
