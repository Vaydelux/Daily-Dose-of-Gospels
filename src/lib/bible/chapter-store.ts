/**
 * Client-side chapter cache — the reader's "shelf".
 *
 * Three layers reduce repeat network waits and help keep page turns responsive
 * while respecting bible-api.com's 15-requests-per-30-seconds ceiling:
 *
 *   1. Session memory  — a Map, so flipping back and forth inside one visit
 *                        costs zero network calls.
 *   2. IndexedDB       — visited chapters may persist between visits while the
 *                        browser retains origin storage (recency-capped at 250).
 *                        Cached chapters may be served offline; browser quota
 *                        and storage eviction remain platform-controlled.
 *   3. Network         — only on a true miss; responses also pass through the
 *                        site's own proxy, which carries an immutable
 *                        `max-age=31536000` browser cache header.
 *
 * `prefetchChapter` quietly warms the neighbouring chapters a second after a
 * chapter lands, so "Next" feels like turning a real, already-printed page.
 */

import type { ReaderDoc } from "@/components/bible/types";

/* ─── Layer 1: session memory ─────────────────────────────────────────────── */

const memory = new Map<string, ReaderDoc>();
const MEMORY_CAP = 80;

function memKey(translation: string, bookId: string, chapter: number): string {
  return `${translation.toLowerCase()}:${bookId.toUpperCase()}:${chapter}`;
}

/* ─── Layer 2: IndexedDB ──────────────────────────────────────────────────── */

const DB_NAME = "ddog-bible";
const DB_VERSION = 2;
const STORE = "chapters";
const META_STORE = "meta";
const IDB_CAP = 250;

let dbPromise: Promise<IDBDatabase | null> | null = null;
let retryAfter = 0;
const OPEN_RETRY_MS = 1000;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined" || Date.now() < retryAfter) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  const pending = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish(null), 2500);
    function finish(db: IDBDatabase | null) {
      if (settled) {
        db?.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(db);
    }
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
        if (!req.result.objectStoreNames.contains(META_STORE)) req.result.createObjectStore(META_STORE);
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); if (dbPromise === pending) dbPromise = null; };
        db.onclose = () => { if (dbPromise === pending) dbPromise = null; };
        finish(db);
      };
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
  dbPromise = pending;
  void pending.then(db => {
    if (!db && dbPromise === pending) {
      dbPromise = null;
      retryAfter = Date.now() + OPEN_RETRY_MS;
    }
  });
  return pending;
}

type StoredChapter = { doc: ReaderDoc; at: number };

async function idbGet(key: string): Promise<StoredChapter | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise(resolve => {
    let hit: StoredChapter | null = null;
    try {
      const tx = db.transaction([STORE, META_STORE], "readwrite");
      const store = tx.objectStore(STORE);
      const meta = tx.objectStore(META_STORE);
      const req = store.get(key);
      req.onsuccess = () => {
        const value = req.result as StoredChapter | undefined;
        if (!value?.doc) return;
        const clock = meta.get("recency");
        clock.onsuccess = () => {
          // A database-wide logical clock prevents same-millisecond reads
          // across tabs from producing ambiguous eviction order.
          const at = Math.max(Date.now(), Number(clock.result ?? 0) + 1);
          meta.put(at, "recency");
          store.put({ doc: value.doc, at } satisfies StoredChapter, key);
          hit = { doc: value.doc, at };
        };
      };
      tx.oncomplete = () => resolve(hit);
      tx.onabort = () => resolve(hit);
      tx.onerror = () => resolve(hit);
    } catch {
      resolve(hit);
    }
  });
}

/** Store and evict atomically, before the readwrite transaction completes. */
async function idbPut(key: string, doc: ReaderDoc): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise(resolve => {
    try {
      const tx = db.transaction([STORE, META_STORE], "readwrite");
      const store = tx.objectStore(STORE);
      const meta = tx.objectStore(META_STORE);
      const clock = meta.get("recency");
      clock.onsuccess = () => {
        const at = Math.max(Date.now(), Number(clock.result ?? 0) + 1);
        meta.put(at, "recency");
        const put = store.put({ doc, at } satisfies StoredChapter, key);
        put.onsuccess = () => {
          const count = store.count();
          count.onsuccess = () => {
            if (count.result <= IDB_CAP) return;
            const entries: { key: IDBValidKey; at: number }[] = [];
            const cursor = store.openCursor();
            cursor.onsuccess = () => {
              const item = cursor.result;
              if (item) {
                const value = item.value as StoredChapter | undefined;
                // Preserve the newly written chapter; all other recency
                // values are unique within this database.
                if (item.key !== key) entries.push({ key: item.key, at: value?.at ?? 0 });
                item.continue();
                return;
              }
              entries.sort((left, right) => left.at - right.at);
              for (const entry of entries.slice(0, count.result - IDB_CAP)) {
                store.delete(entry.key);
              }
            };
          };
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/* ─── Public API ──────────────────────────────────────────────────────────── */

/** Memory hit? (Also warms the entry — Map iteration order = insertion.) */
export function peekMemory(translation: string, bookId: string, chapter: number): ReaderDoc | null {
  const key = memKey(translation, bookId, chapter);
  const hit = memory.get(key);
  if (!hit) return null;
  memory.delete(key);
  memory.set(key, hit); // refresh recency
  return hit;
}

/** Memory → IndexedDB. Resolves null on a miss. */
export async function getCachedChapter(
  translation: string,
  bookId: string,
  chapter: number,
): Promise<ReaderDoc | null> {
  const key = memKey(translation, bookId, chapter);
  const memHit = memory.get(key);
  if (memHit) {
    memory.delete(key);
    memory.set(key, memHit);
    return memHit;
  }
  const stored = await idbGet(key);
  if (stored?.doc) {
    rememberInMemory(key, stored.doc);
    return stored.doc;
  }
  return null;
}

function rememberInMemory(key: string, doc: ReaderDoc) {
  memory.delete(key); // refresh existing key without evicting an unrelated entry
  while (memory.size >= MEMORY_CAP) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
  memory.set(key, doc);
}

/** Persist a freshly fetched (or freshly served) chapter to both layers. */
export async function storeChapter(doc: ReaderDoc): Promise<void> {
  const key = memKey(doc.translationId, doc.bookId, doc.chapter);
  rememberInMemory(key, doc);
  await idbPut(key, doc);
}

/* ─── Network fetch + prefetch ────────────────────────────────────────────── */

async function fetchFromNetwork(params: { translationId: string; bookId: string; chapter: number }): Promise<ReaderDoc> {
  const search = new URLSearchParams({
    book: params.bookId,
    chapter: String(params.chapter),
    translation: params.translationId,
  });
  const res = await fetch(`/api/bible/chapter?${search.toString()}`);
  const json = (await res.json()) as {
    error?: string;
    translationId?: string;
    translationName?: string;
    licenseNote?: string;
    bookId?: string;
    bookName?: string;
    chapter?: number;
    verses?: ReaderDoc["verses"];
  };
  if (!res.ok || !json.verses?.length) {
    throw new Error(json.error || "That chapter could not be fetched. Please try again.");
  }
  return {
    translationId: json.translationId ?? params.translationId,
    translationName: json.translationName ?? params.translationId.toUpperCase(),
    licenseNote: json.licenseNote ?? "Public Domain",
    bookId: json.bookId ?? params.bookId,
    bookName: json.bookName ?? params.bookId,
    chapter: json.chapter ?? params.chapter,
    verses: json.verses,
    highlight: [],
  };
}

const inFlight = new Map<string, Promise<ReaderDoc>>();

/**
 * Fetch a chapter through memory → IndexedDB → network, caching on the way
 * back. The source indicates which lookup served the chapter.
 */
export async function getChapter(
  translation: string,
  bookId: string,
  chapter: number,
): Promise<{ doc: ReaderDoc; source: "memory" | "shelf" | "network" }> {
  const key = memKey(translation, bookId, chapter);
  const memHit = memory.get(key);
  if (memHit) {
    memory.delete(key);
    memory.set(key, memHit);
    return { doc: memHit, source: "memory" };
  }

  const cached = await idbGet(key);
  if (cached?.doc) {
    rememberInMemory(key, cached.doc);
    return { doc: cached.doc, source: "shelf" };
  }

  const existing = inFlight.get(key);
  if (existing) return { doc: await existing, source: "network" };

  const pending = fetchFromNetwork({ translationId: translation, bookId, chapter })
    .then(async (doc) => {
      await storeChapter(doc);
      return doc;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, pending);
  const doc = await pending;
  return { doc, source: "network" };
}

/**
 * Quietly warm a chapter for later. Returns true when the chapter is now
 * available in memory (was cached or just arrived). Persistent writes are
 * best-effort and not guaranteed. Never throws.
 */
export async function prefetchChapter(
  translation: string,
  bookId: string,
  chapter: number,
): Promise<boolean> {
  try {
    const key = memKey(translation, bookId, chapter);
    if (peekMemory(translation, bookId, chapter)) return true;
    const cached = await idbGet(key);
    if (cached?.doc) {
      rememberInMemory(key, cached.doc);
      return true;
    }
    await getChapter(translation, bookId, chapter);
    return true;
  } catch {
    return false;
  }
}
