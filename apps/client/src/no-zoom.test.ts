import { afterEach, describe, expect, it, vi } from 'vitest';
import { preventPageZoom } from './no-zoom';

/** preventPageZoom on a stand-in document; tap(at, matches) sends a touchend at `at` ms on an element matching `matches`. */
function setup() {
  const listeners = new Map<string, (e: unknown) => void>();
  const doc = { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn) } as unknown as Document;
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  preventPageZoom(doc);
  return (at: number, matches: string[] = []): boolean => {
    now = at;
    const target = { closest: (sel: string) => (sel.split(',').some((s) => matches.includes(s.trim())) ? target : null) };
    const e = { touches: [], target, preventDefault: vi.fn() };
    listeners.get('touchend')!(e);
    return e.preventDefault.mock.calls.length > 0;
  };
}

afterEach(() => vi.restoreAllMocks());

describe('preventPageZoom', () => {
  it('cancels the touchend of a second tap within 350 ms on the page, not of a slower one', () => {
    const tap = setup();
    expect(tap(1000)).toBe(false);
    expect(tap(1200)).toBe(true);
    expect(tap(1600)).toBe(false);
  });

  it('keeps the touchend of form fields', () => {
    const tap = setup();
    tap(1000);
    expect(tap(1100, ['input'])).toBe(false);
  });

  it('keeps the touchend (and so the click) of quick taps inside [data-quick-taps]: the chat sheet\'s tab, then "Senden"', () => {
    const tap = setup();
    expect(tap(1000)).toBe(false); // the chat button (acts on pointerdown)
    expect(tap(1250, ['[data-quick-taps]'])).toBe(false); // tab "Welt"
    expect(tap(1360, ['[data-quick-taps]'])).toBe(false); // "Senden"
  });
});
