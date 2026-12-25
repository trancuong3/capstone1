/**
 * Stable idempotency for a user's retry of an exact scan save.
 * Only a digest and an opaque random operation ID are stored in sessionStorage.
 * An explicit new save after a confirmed response receives a new ID.
 */
import {
  getApiActorGeneration,
  registerCacheResetListener,
} from "@/lib/api/read-cache";

export interface ScanSaveOperation {
  readonly id: string;
  confirm(): void;
}

const UUID_PATTERN = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const STORAGE_PREFIX = "viread:scan-save-operation:v1:";

function randomOperationId(cryptoSource: Crypto): string {
  if (typeof cryptoSource.randomUUID === "function") {
    return cryptoSource.randomUUID();
  }
  const bytes = cryptoSource.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

async function digest(
  cryptoSource: Crypto,
  bytes: ArrayBuffer,
): Promise<string> {
  const hashed = await cryptoSource.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hashed), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function createScanSaveOperationCache(
  getStorage: () => Storage | null = safeSessionStorage,
  getCrypto: () => Crypto = () => globalThis.crypto,
) {
  let operations = new WeakMap<File, Map<string, Promise<ScanSaveOperation>>>();
  let fileDigests = new WeakMap<File, Promise<string | null>>();
  let epoch = 0;

  function getFileDigest(file: File): Promise<string | null> {
    const existing = fileDigests.get(file);
    if (existing) return existing;
    const pending = (async () => {
      try {
        return await digest(getCrypto(), await file.arrayBuffer());
      } catch {
        // A denied storage/crypto surface must not disable in-memory retry.
        return null;
      }
    })();
    fileDigests.set(file, pending);
    return pending;
  }

  function get(
    file: File,
    actorId: string | null,
    scanJobId: string | null,
    fields: unknown,
  ): Promise<ScanSaveOperation> {
    const signature = JSON.stringify([actorId, scanJobId, fields]);
    let bySignature = operations.get(file);
    if (!bySignature) {
      bySignature = new Map();
      operations.set(file, bySignature);
    }
    const existing = bySignature.get(signature);
    if (existing) return existing;

    const entries = bySignature;
    const currentEpoch = epoch;
    const pending = (async (): Promise<ScanSaveOperation> => {
      let storageKey: string | null = null;
      let storage: Storage | null = null;
      // The job and authenticated actor scope prevent unrelated saves from
      // sharing a persisted retry identity.
      if (actorId && scanJobId) {
        try {
          const fileHash = await getFileDigest(file);
          if (fileHash) {
            const bytes = new TextEncoder().encode(
              JSON.stringify([fileHash, signature]),
            );
            storageKey =
              STORAGE_PREFIX + (await digest(getCrypto(), bytes.buffer));
            storage = getStorage();
          }
        } catch {
          storage = null;
        }
      }

      if (currentEpoch !== epoch) {
        throw new DOMException("Scan save actor changed", "AbortError");
      }
      let id: string | null = null;
      if (storage && storageKey) {
        try {
          const stored = storage.getItem(storageKey);
          if (stored && UUID_PATTERN.test(stored)) id = stored;
        } catch {
          // Fall back to the exact in-memory intent.
        }
      }
      id ??= randomOperationId(getCrypto());
      if (storage && storageKey) {
        try {
          storage.setItem(storageKey, id);
        } catch {
          // The in-memory operation remains available.
        }
      }
      const confirmedId = id;
      return {
        id: confirmedId,
        confirm() {
          if (entries.get(signature) === pending) entries.delete(signature);
          if (storage && storageKey) {
            try {
              if (storage.getItem(storageKey) === confirmedId) {
                storage.removeItem(storageKey);
              }
            } catch {
              // Storage may have become unavailable after the completed save.
            }
          }
        },
      };
    })();
    entries.set(signature, pending);
    void pending.catch(() => {
      if (entries.get(signature) === pending) entries.delete(signature);
    });
    return pending;
  }

  function clear() {
    epoch += 1;
    operations = new WeakMap();
    fileDigests = new WeakMap();
    try {
      const storage = getStorage();
      if (!storage) return;
      for (let index = storage.length - 1; index >= 0; index -= 1) {
        const key = storage.key(index);
        if (key?.startsWith(STORAGE_PREFIX)) storage.removeItem(key);
      }
    } catch {
      // Denied storage is advisory only; in-memory intents were cleared.
    }
  }

  return { get, clear };
}

export const scanSaveOperationCache = createScanSaveOperationCache();
let lastActorGeneration = getApiActorGeneration();
registerCacheResetListener(() => {
  const next = getApiActorGeneration();
  if (next !== lastActorGeneration) {
    lastActorGeneration = next;
    scanSaveOperationCache.clear();
  }
});
