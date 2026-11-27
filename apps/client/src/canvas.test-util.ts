/**
 * A stand-in for a canvas element in tests (no DOM here): its 2D context takes every call, measureText answers 10 px
 * per character, gradients take colour stops. Enough for the code that draws labels and sprites into textures.
 */
export function fakeCanvas(): { width: number; height: number; getContext: () => unknown } {
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get: (t, k) => {
      if (k in t) return t[k];
      if (k === 'measureText') return (s: string) => ({ width: s.length * 10 });
      if (k === 'createRadialGradient' || k === 'createLinearGradient') return () => ({ addColorStop: () => {} });
      return () => {};
    },
    set: (t, k, v) => {
      t[k] = v;
      return true;
    },
  });
  return { width: 0, height: 0, getContext: () => ctx };
}
