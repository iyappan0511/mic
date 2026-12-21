import QuickCrypto, {install} from 'react-native-quick-crypto';
import {PIN_LENGTH} from '../config';
import type {PinHashBundle} from '../types';

/**
 * PIN hashing.
 *
 * react-native-quick-crypto (pinned ~0.7.17 in package.json) provides a
 * native, Node-crypto-compatible API. install() wires its JSI bindings;
 * createHash/randomBytes below are the real native implementations, not a
 * JS placeholder. Verify against the installed version's README if you
 * upgrade — v1.x moved to Nitro modules and needs an extra dependency.
 *
 * Scheme: hash = SHA256 iterated `iterations` times over (salt, PIN),
 * salt = 16 random bytes per pairing. This slows offline guessing if a
 * hash leaks; it does NOT make a 6-digit PIN strong on its own. The
 * server must additionally: expire pairing codes in minutes, rate-limit
 * and lock out join attempts per code/IP/device, and only accept hashes
 * over TLS. See README "PIN security model" (incl. pass-the-hash note).
 */
try { install(); } catch {}

export const PIN_HASH_ITERATIONS = 60000;

function sha256Hex(input: string): string {
  return QuickCrypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function isValidPin(pin: string): boolean {
  return new RegExp(`^\\d{${PIN_LENGTH}}$`).test(pin);
}

/** Cryptographically random 6-digit PIN, rejection-sampled to avoid modulo bias. */
export function generatePin(): string {
  const max = 10 ** PIN_LENGTH;
  const limit = Math.floor(0xffffffff / max) * max;
  for (;;) {
    const bytes = QuickCrypto.randomBytes(4);
    const value =
      ((bytes[0] ?? 0) << 24) |
      ((bytes[1] ?? 0) << 16) |
      ((bytes[2] ?? 0) << 8) |
      (bytes[3] ?? 0);
    const unsigned = value >>> 0;
    if (unsigned < limit) {
      return String(unsigned % max).padStart(PIN_LENGTH, '0');
    }
  }
}

export function hashPinWithSalt(
  pin: string,
  saltHex: string,
  iterations: number = PIN_HASH_ITERATIONS,
): string {
  if (!isValidPin(pin)) {
    throw new Error(`PIN must be exactly ${PIN_LENGTH} digits.`);
  }
  let hash = sha256Hex(`${saltHex}:${pin}`);
  for (let i = 1; i < iterations; i += 1) {
    hash = sha256Hex(`${hash}:${saltHex}`);
  }
  return hash;
}

/** Sender side: create a fresh salt + hash to register with the server. */
export function createPinHash(pin: string): PinHashBundle {
  const saltHex = QuickCrypto.randomBytes(16).toString('hex');
  return {
    algorithm: 'sha256-iterated',
    iterations: PIN_HASH_ITERATIONS,
    saltHex,
    hashHex: hashPinWithSalt(pin, saltHex, PIN_HASH_ITERATIONS),
  };
}

/** Constant-time comparison of two equal-length hex strings. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Local verification (e.g. re-checking a PIN the user just typed). */
export function verifyPin(pin: string, bundle: PinHashBundle): boolean {
  if (!isValidPin(pin)) {
    return false;
  }
  const candidate = hashPinWithSalt(pin, bundle.saltHex, bundle.iterations);
  return timingSafeEqualHex(candidate, bundle.hashHex);
}
