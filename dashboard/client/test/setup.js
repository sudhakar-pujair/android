import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// jsdom 25 does not expose Web Storage by default, so provide a minimal,
// spec-shaped localStorage/sessionStorage backed by an in-memory map. This is
// only for the test environment; the browser supplies the real thing.
function makeStorage() {
  let store = new Map();
  return {
    getItem(key) {
      return store.has(String(key)) ? store.get(String(key)) : null;
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
    removeItem(key) {
      store.delete(String(key));
    },
    clear() {
      store = new Map();
    },
    key(i) {
      return Array.from(store.keys())[i] ?? null;
    },
    get length() {
      return store.size;
    },
  };
}

if (typeof window.localStorage === 'undefined') {
  Object.defineProperty(window, 'localStorage', {
    value: makeStorage(),
    configurable: true,
  });
}
if (typeof window.sessionStorage === 'undefined') {
  Object.defineProperty(window, 'sessionStorage', {
    value: makeStorage(),
    configurable: true,
  });
}

// Unmount React trees and clear the DOM between tests.
afterEach(() => {
  cleanup();
});
