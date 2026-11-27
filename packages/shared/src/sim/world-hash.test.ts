/// <reference types="node" />
import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { worldHash } from './world-hash';

test('worldHash: first 12 hex digits of SHA-256, without Web Crypto (plain-http LAN pages have no crypto.subtle)', async () => {
  const subtle = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    for (const s of ['', '{"version":2}', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'ä'.repeat(1000)]) {
      const bytes = new TextEncoder().encode(s);
      const h = await worldHash(bytes.buffer.slice(0));
      expect(h).toBe(createHash('sha256').update(bytes).digest('hex').slice(0, 12));
      expect(h).toMatch(/^[0-9a-f]{12}$/);
    }
  } finally {
    if (subtle) Object.defineProperty(globalThis, 'crypto', subtle);
  }
});
