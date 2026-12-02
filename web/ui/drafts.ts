// Drafts that survive a reload or a closed tab (user report 2026-11-28: on the phone the page was
// sometimes gone in the middle of an entry, e.g. after taking a photo, and everything typed was lost).
// The meal chat keeps its photos here, so it uses IndexedDB (localStorage holds only a few MB); without
// IndexedDB (private mode) a draft lives only as long as the page. A draft older than MAX_AGE_MS is dropped.
const DB_NAME = "drafts";
const STORE = "drafts";
export const MAX_AGE_MS = 6 * 60 * 60000;

/** A stored draft: whatever the form or chat keeps, plus when it was saved. */
export type Draft = Record<string, unknown> & { saved_at?: number };

let opening: Promise<IDBDatabase | null> | null = null;
const memory = new Map<string, Draft>();

function database(): Promise<IDBDatabase | null> {
  if (!opening)
    opening = new Promise(resolve => {
      try {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  return opening;
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  const db = await database();
  if (!db) return null;
  return new Promise<T | null>(resolve => {
    try {
      const request = action(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadDraft<T extends Draft = Draft>(key: string): Promise<T | null> {
  const value = memory.get(key) ?? ((await run("readonly", store => store.get(key))) as Draft | null);
  if (!value) return null;
  if (!(Date.now() - (value.saved_at || 0) < MAX_AGE_MS)) {
    dropDraft(key);
    return null;
  }
  return value as T;
}

export async function saveDraft(key: string, value: Record<string, unknown>): Promise<void> {
  const stored = { ...value, saved_at: Date.now() };
  memory.set(key, stored);
  await run("readwrite", store => store.put(stored, key));
}

export async function dropDraft(key: string): Promise<void> {
  memory.delete(key);
  await run("readwrite", store => store.delete(key));
}

// The keys: the chat opened from the entry form, and the chat of a saved meal's card ("Nachbessern").
export const CHAT_ENTRY = "chat:entry";
export const chatForEvent = (eventId: string): string => `chat:event:${eventId}`;
