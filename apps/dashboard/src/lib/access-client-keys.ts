import { createWebAccessClientKeyStore } from '@nemu/controller'

/**
 * This browser's Access Client keys: non-extractable Web Crypto keys in
 * IndexedDB, one record per Home (ADR-0001). IndexedDB opens on first use,
 * so server rendering never touches it. Browsers that cannot make these keys,
 * or whose IndexedDB loses them (iOS Safari drops X25519 keys), cannot pair
 * (`supported()` is false; `generate` and `save` throw `unsupported_browser`).
 */
export const dashboardKeyStore = createWebAccessClientKeyStore()
