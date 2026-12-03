import type { DBSchema, IDBPDatabase, IDBPObjectStore } from "idb";
import { openDB } from "idb";
import { AsyncStorageError } from "../AsyncStorageError";
import type { StorageEntry } from "./types";
import { toStorageEntry } from "./types";

const WebStorageTableName = "entries" as const;
const WebStorageVersion = 2 as const;

export interface AsyncStorageWeb extends DBSchema {
  [WebStorageTableName]: {
    key: string;
    value: StorageEntry;
  };
}

/**
 * Registry to keep one IndexedDB connection per database name.
 */
class IndexedDBConnectionRegistry {
  private registry: Map<string, Promise<IDBPDatabase<AsyncStorageWeb>>> =
    new Map();

  public TableName = WebStorageTableName;

  public getOrCreate(dbName: string): Promise<IDBPDatabase<AsyncStorageWeb>> {
    if (this.registry.has(dbName)) {
      return this.registry.get(dbName)!;
    }
    const db = openDB<AsyncStorageWeb>(dbName, WebStorageVersion, {
      upgrade: (db, oldVersion, _newVersion, transaction) => {
        if (!db.objectStoreNames.contains(WebStorageTableName)) {
          db.createObjectStore(WebStorageTableName);
        }

        // v1 stored plain strings. Wrap every legacy payload into a
        // non-expiring entry so existing data survives the schema change.
        if (oldVersion < WebStorageVersion) {
          void migrateLegacyEntries(
            transaction.objectStore(WebStorageTableName)
          );
        }
      },
      blocked: (
        currentVersion: number,
        blockedVersion: number | null,
        _: IDBVersionChangeEvent
      ) => {
        throw AsyncStorageError.jsError(
          `New version (${blockedVersion}) is blocked by current one (${currentVersion})`,
          AsyncStorageError.Type.WebStorageError
        );
      },
      blocking: (
        currentVersion: number,
        blockedVersion: number | null,
        _: IDBVersionChangeEvent
      ) => {
        throw AsyncStorageError.jsError(
          `Current db version (${currentVersion}) is blocking upgrade to next version (${blockedVersion})`,
          AsyncStorageError.Type.WebStorageError
        );
      },
    });

    this.registry.set(dbName, db);

    // in case of error while opening, clear the storage to retry
    db.catch((err) => {
      this.registry.delete(dbName);
      throw err;
    });

    return db;
  }
}

export default new IndexedDBConnectionRegistry();

/**
 * Rewrites every v1 plain-string payload as a non-expiring entry. The cursor
 * is awaited inside the upgrade transaction, so the migration completes before
 * the database becomes available.
 */
async function migrateLegacyEntries(
  store: IDBPObjectStore<
    AsyncStorageWeb,
    (typeof WebStorageTableName)[],
    typeof WebStorageTableName,
    "versionchange"
  >
): Promise<void> {
  let cursor = await store.openCursor();
  while (cursor) {
    cursor.update(toStorageEntry(cursor.value));
    cursor = await cursor.continue();
  }
}
