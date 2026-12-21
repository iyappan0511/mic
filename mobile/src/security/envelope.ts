import type {SignalingEnvelope} from '../types';

/** Fresh nonce + timestamp stamped on every signaling/control message. */
export function makeEnvelope(): SignalingEnvelope {
  return {
    nonce: Array.from({length: 32}, () => Math.floor(Math.random() * 16).toString(16)).join(''),
    timestamp: Date.now(),
  };
}

const MAX_AGE_MS = 5 * 60 * 1000;
const seenNonces = new Map<string, number>();

/**
 * Replay/staleness guard for inbound signaling/control messages.
 * Messages without a nonce/timestamp, older than 5 minutes, or with a
 * nonce already seen are rejected. (Server-originated presence events
 * are not required to carry an envelope; peer messages are.)
 */
export function validateEnvelope(payload: {
  nonce?: unknown;
  timestamp?: unknown;
}): boolean {
  if (typeof payload.nonce !== 'string' || payload.nonce.length < 16) {
    return false;
  }
  if (typeof payload.timestamp !== 'number') {
    return false;
  }
  const now = Date.now();
  if (Math.abs(now - payload.timestamp) > MAX_AGE_MS) {
    return false;
  }
  if (seenNonces.has(payload.nonce)) {
    return false;
  }
  seenNonces.set(payload.nonce, now);
  // Prune occasionally so the cache cannot grow unbounded.
  if (seenNonces.size > 512) {
    for (const [nonce, seenAt] of seenNonces) {
      if (now - seenAt > MAX_AGE_MS) {
        seenNonces.delete(nonce);
      }
    }
  }
  return true;
}
