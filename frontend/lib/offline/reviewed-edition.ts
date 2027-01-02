// Quiet reading and audio reading keep separate IndexedDB stores. Link them
// with a small, synchronous edition marker so a denial also takes effect in
// an unopened store, in other tabs and while a previous request is in flight.
// This is only an invalidation mechanism. Both readers must still validate
// the complete server review, account, revision and bytes independently.
// Versions 1 and 2 could predate a full image review. Never reuse their
// edition markers, including when both the text and image bytes are identical.
export const OFFLINE_REVIEW_VERSION = 3;
export const OFFLINE_TEXT_REVIEW_VERSION = 4;

// A v4 grant expressly lacks a complete image review. Keeping the version
// in the edition digest prevents an older client from treating it as v3.
export function validOfflineReview(
  version: number | undefined,
  scope?: string | null,
) {
  return (
    (version === OFFLINE_REVIEW_VERSION && scope == null) ||
    (version === OFFLINE_TEXT_REVIEW_VERSION && scope === "TEXT_ONLY")
  );
}
const prefix = "viread:offline-edition:";
const changed = "viread:offline-edition-changed";
// A blocked or full storage area must still retire an in-flight response
// and a live online reader in this tab. Memory may deny, never grant.
const unsavedHolds = new Map<string, string>();
let holdNumber = 0;

function key(owner: string, book: string) {
  return prefix + encodeURIComponent(owner) + ":" + encodeURIComponent(book);
}

export function currentEdition(owner: string, book: string) {
  const storageKey = key(owner, book);
  const hold = unsavedHolds.get(storageKey);
  if (hold) return hold;
  try {
    return localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

export function hasCurrentEdition(owner: string, book: string, stamp?: string) {
  return (
    typeof stamp === "string" &&
    stamp.startsWith("checked:") &&
    currentEdition(owner, book) === stamp
  );
}

function write(owner: string, book: string, value: string) {
  const storageKey = key(owner, book);
  try {
    localStorage.setItem(storageKey, value);
    unsavedHolds.delete(storageKey);
  } catch {
    unsavedHolds.set(storageKey, "held:local:" + ++holdNumber);
    // Quota errors must not leave an old approval in place.
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // When storage is unavailable all reads fail closed.
    }
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(changed));
}

export function withholdEdition(owner: string, book: string) {
  // Rotate even when a download has started without a previous local copy.
  write(
    owner,
    book,
    "held:" + globalThis.crypto?.randomUUID?.() + ":" + Date.now(),
  );
}

export function forgetEditions(owner: string | null) {
  const target = owner ? prefix + encodeURIComponent(owner) + ":" : prefix;
  for (const storageKey of unsavedHolds.keys()) {
    if (storageKey.startsWith(target)) unsavedHolds.delete(storageKey);
  }
  try {
    for (let index = localStorage.length - 1; index >= 0; --index) {
      const entry = localStorage.key(index);
      if (entry?.startsWith(target)) localStorage.removeItem(entry);
    }
  } catch {
    // Other storage can still be purged when localStorage is disabled.
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(changed));
}

export function subscribeToEditionChanges(listener: () => void) {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith(prefix)) listener();
  };
  window.addEventListener(changed, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener("storage", onStorage);
  };
}

// A catalog response can contain books whose IDs we do not know yet.
// Remember the family's markers before requesting it. An existing hold
// never authorizes a read, but a *fresh* server response may replace it.
function catalogMarkers(owner: string, book: string | null) {
  const markers = new Map<string, string>();
  if (book !== null) {
    const value = currentEdition(owner, book);
    if (value) markers.set(book, value);
    return markers;
  }
  const family = key(owner, "");
  const remember = (entry: string) => {
    if (!entry.startsWith(family)) return;
    try {
      const id = decodeURIComponent(entry.slice(family.length));
      const value = currentEdition(owner, id);
      if (value) markers.set(id, value);
    } catch {
      // Ignore a malformed storage key. It cannot grant access.
    }
  };
  try {
    for (let i = 0; i < localStorage.length; i++) {
      remember(localStorage.key(i) ?? "");
    }
  } catch {
    // A blocked storage area still has in-memory withdrawals.
  }
  for (const entry of unsavedHolds.keys()) remember(entry);
  return markers;
}

/** Retire a catalog item or a preparation screen on withdrawal, including
 * while its request is pending. A first download of a checked copy is safe.
 * Readers already displaying text use the stricter watchOpenedEdition. */
export function watchCatalogAccess(
  owner: string | null,
  book: string | null,
  onWithdrawn: (id: string) => void,
) {
  if (!owner) return () => undefined;
  let observed = catalogMarkers(owner, book);
  const check = () => {
    const before = observed;
    observed = catalogMarkers(owner, book);
    for (const id of new Set([...before.keys(), ...observed.keys()])) {
      const previous = before.get(id);
      const next = observed.get(id);
      if (next === previous) continue;
      if (next?.startsWith("checked:") && !previous?.startsWith("checked:"))
        continue;
      onWithdrawn(id);
    }
  };
  const unsubscribe = subscribeToEditionChanges(check);
  window.addEventListener("pageshow", check);
  document.addEventListener("visibilitychange", check);
  return () => {
    unsubscribe();
    window.removeEventListener("pageshow", check);
    document.removeEventListener("visibilitychange", check);
  };
}

/** Retire a live reader, including a page and audio already in memory.
 * A late load must also present the marker it observed before awaiting I/O.
 * New permission can open a new reader, never restart this one. */
export function watchOpenedEdition(
  owner: string,
  book: string,
  onChange: () => void,
  opened = currentEdition(owner, book),
) {
  let active = true;
  function check() {
    if (!active || currentEdition(owner, book) === opened) return;
    stop();
    onChange();
  }
  const unsubscribe = subscribeToEditionChanges(check);
  function stop() {
    if (!active) return;
    active = false;
    unsubscribe();
    window.removeEventListener("pageshow", check);
    document.removeEventListener("visibilitychange", check);
  }
  window.addEventListener("pageshow", check);
  document.addEventListener("visibilitychange", check);
  check();
  return stop;
}

interface EditionPage {
  readonly page_number: number;
  readonly page_id: string;
  readonly page_revision_id: string;
  readonly text_sha256: string | undefined;
  readonly image_sha256: string | undefined;
}

// Both stores describe the same reviewed source, even when quiet mode
// downloads no media. A different rendering of the same words is a new
// edition. Per-child audio preferences do not change the source.
async function editionDigest(
  context: string | null | undefined,
  scope: string,
  pages: readonly EditionPage[],
  version = OFFLINE_REVIEW_VERSION,
  reviewScope?: string | null,
) {
  if (!validOfflineReview(version, reviewScope))
    throw new Error("Invalid offline review scope.");
  const edition = JSON.stringify([
    version,
    ...(version === OFFLINE_TEXT_REVIEW_VERSION ? [reviewScope] : []),
    context,
    scope,
    [...pages]
      .sort((a, b) => a.page_number - b.page_number)
      .map((p) => [
        p.page_number,
        p.page_id,
        p.page_revision_id,
        p.text_sha256,
        p.image_sha256,
      ]),
  ]);
  const bytes = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(edition),
  );
  return Array.from(new Uint8Array(bytes), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

export async function matchesEditionContents(
  stamp: string | undefined,
  context: string | null | undefined,
  scope: string,
  pages: readonly EditionPage[],
  version = OFFLINE_REVIEW_VERSION,
  reviewScope?: string | null,
) {
  if (typeof stamp !== "string" || !stamp.startsWith("checked:")) return false;
  try {
    return stamp.endsWith(
      ":" + (await editionDigest(context, scope, pages, version, reviewScope)),
    );
  } catch {
    return false;
  }
}

export class ReviewedEditionStorageError extends Error {
  constructor() {
    super("This offline edition could not be saved.");
    this.name = "ReviewedEditionStorageError";
  }
}

export async function recordReviewedEdition(
  owner: string,
  book: string,
  previous: string | null,
  context: string | null | undefined,
  scope: string,
  pages: readonly EditionPage[],
  stillActive: () => boolean,
  version = OFFLINE_REVIEW_VERSION,
  reviewScope?: string | null,
) {
  const digest = await editionDigest(
    context,
    scope,
    pages,
    version,
    reviewScope,
  );
  if (!stillActive() || currentEdition(owner, book) !== previous)
    throw new Error("This book download is no longer current.");
  if (previous?.startsWith("checked:") && previous.endsWith(":" + digest))
    return previous;
  // Never revive a withdrawn copy, even when the new grant is for the same
  // revision. No page text, title, URL or credential goes into localStorage.
  const stamp = "checked:" + globalThis.crypto.randomUUID() + ":" + digest;
  write(owner, book, stamp);
  if (!hasCurrentEdition(owner, book, stamp))
    throw new ReviewedEditionStorageError();
  return stamp;
}
