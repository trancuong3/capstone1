// Minimal atomic IndexedDB double for offline pack fixtures. No real device storage.
export function durableStorageDouble() {
  const rows = new Map<string, unknown>();
  const blobs = new Map<string, unknown>();
  const sessions = new Map<string, unknown>();
  const events = new Map<string, unknown>();
  const outbox = new Map<string, unknown>();
  let failure: "error" | "abort" | null = null;
  const db = {
    close: () => undefined,
    transaction: () => {
      const operations: (() => void)[] = [];
      let scheduled = false;
      const stage = (operation: () => void) => {
        operations.push(operation);
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          if (failure) {
            const kind = failure;
            failure = null;
            if (kind === "abort") tx.onabort?.();
            else tx.onerror?.();
          } else {
            for (const operation of operations) operation();
            tx.oncomplete?.();
          }
        });
      };
      const tx = {
        error: null,
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        abort: () => {
          operations.length = 0;
          failure = "abort";
        },
        objectStore: (name: string) => {
          const store =
            name === "blobs"
              ? blobs
              : name === "sessions"
                ? sessions
                : name === "events"
                  ? events
                  : name === "outbox"
                    ? outbox
                    : rows;
          return {
            put: (record: {
              key?: string;
              storageKey?: string;
              partitionBookKey?: string;
              blobKey?: string;
              sessionKey?: string;
              client_sync_id?: string;
            }) => {
              const key =
                record.storageKey ??
                record.blobKey ??
                record.sessionKey ??
                record.client_sync_id ??
                record.partitionBookKey ??
                record.key!;
              stage(() => store.set(key, structuredClone(record)));
            },
            delete: (range: string | { lower: string; upper: string }) =>
              stage(() => {
                if (typeof range === "string") store.delete(range);
                else
                  for (const key of store.keys()) {
                    if (key >= range.lower && key <= range.upper)
                      store.delete(key);
                  }
              }),
            get: (key: string) => {
              const request = {
                result: store.get(key),
                onsuccess: null as (() => void) | null,
              };
              queueMicrotask(() => request.onsuccess?.());
              return request;
            },
            getAll: () => {
              const request = {
                result: Array.from(store.values()),
                onsuccess: null as (() => void) | null,
              };
              queueMicrotask(() => request.onsuccess?.());
              return request;
            },
          };
        },
      };
      return tx;
    },
  };
  return {
    rows,
    blobs,
    outbox,
    failNextWrite(kind: "error" | "abort" = "error") {
      failure = kind;
    },
    open: () => {
      const request = { result: db, onsuccess: null as (() => void) | null };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  };
}

export function unavailableIdbOpen() {
  const request = { onerror: null as (() => void) | null };
  queueMicrotask(() => request.onerror?.());
  return request;
}
