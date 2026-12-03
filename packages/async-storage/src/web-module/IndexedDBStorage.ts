import { AsyncStorageError } from "../AsyncStorageError";
import registry from "./IndexedDBConnectionRegistry";
import {
  isExpired,
  toStorageEntry,
  type StorageEntry,
  type StorageEntryInput,
  type StorageEntryResult,
} from "./types";

class IndexedDBStorage {
  constructor(private dbName: string) {}

  getValues = async (keys: string[]): Promise<StorageEntryResult[]> => {
    try {
      const db = await this.db();
      const tx = db.transaction(registry.TableName, "readonly");
      const store = tx.objectStore(registry.TableName);
      const expired: { key: string; expiresAt: number }[] = [];

      const result = await Promise.all(
        keys.map(async (key) => {
          const persisted = await store.get(key);
          if (persisted == null) {
            return { key, value: null };
          }
          const entry = toStorageEntry(persisted);
          if (isExpired(entry)) {
            expired.push({ key, expiresAt: entry.expiresAt as number });
            return { key, value: null };
          }
          return { key, value: entry.value };
        })
      );

      await tx.done;
      if (expired.length > 0) {
        await this.purgeExpired(expired);
      }
      return result;
    } catch (e: any) {
      throw this.createError(e);
    }
  };

  setValues = async (
    values: StorageEntryInput[]
  ): Promise<StorageEntryResult[]> => {
    try {
      const db = await this.db();
      const tx = db.transaction(registry.TableName, "readwrite");
      const store = tx.objectStore(registry.TableName);

      const result = await Promise.all(
        values.map(async (entry) => {
          const storedEntry: StorageEntry = {
            value: entry.value,
            expiresAt: entry.expiresAt ?? null,
          };
          await store.put(storedEntry, entry.key);
          return { key: entry.key, value: entry.value };
        })
      );

      await tx.done;
      return result;
    } catch (e: any) {
      throw this.createError(e);
    }
  };

  removeValues = async (keys: string[]): Promise<void> => {
    try {
      const db = await this.db();
      const tx = db.transaction(registry.TableName, "readwrite");
      const store = tx.objectStore(registry.TableName);

      await Promise.all(
        keys.map(async (key) => {
          await store.delete(key);
        })
      );
    } catch (e: any) {
      throw this.createError(e);
    }
  };

  clearStorage = async (): Promise<void> => {
    try {
      const db = await this.db();
      await db.clear(registry.TableName);
    } catch (e: any) {
      throw this.createError(e);
    }
  };

  getKeys = async (): Promise<string[]> => {
    try {
      const db = await this.db();
      const allEntries = await db.getAll(registry.TableName);
      const allKeys = await db.getAllKeys(registry.TableName);
      const expired: { key: string; expiresAt: number }[] = [];
      const liveKeys: string[] = [];

      allEntries.forEach((persisted, index) => {
        const key = allKeys[index];
        if (key === undefined) {
          return;
        }
        const entry = toStorageEntry(persisted);
        if (isExpired(entry)) {
          expired.push({ key, expiresAt: entry.expiresAt as number });
        } else {
          liveKeys.push(key);
        }
      });

      if (expired.length > 0) {
        await this.purgeExpired(expired);
      }
      return liveKeys;
    } catch (e: any) {
      throw this.createError(e);
    }
  };

  private db = () => registry.getOrCreate(this.dbName);

  /**
   * Removes entries that were observed as expired. A record is deleted only
   * when the expiration timestamp read earlier still matches the one stored,
   * so a rewrite that happened between the read and the delete is preserved.
   */
  private purgeExpired = async (
    expired: { key: string; expiresAt: number }[]
  ): Promise<void> => {
    const db = await this.db();
    const tx = db.transaction(registry.TableName, "readwrite");
    const store = tx.objectStore(registry.TableName);

    await Promise.all(
      expired.map(async ({ key, expiresAt }) => {
        const current = await store.get(key);
        if (current === undefined) {
          return;
        }
        const entry = toStorageEntry(current);
        if (entry.expiresAt === expiresAt) {
          await store.delete(key);
        }
      })
    );

    await tx.done;
  };

  private createError(e: any): AsyncStorageError {
    if (e instanceof AsyncStorageError) {
      return e;
    }
    return AsyncStorageError.jsError(
      e?.message ?? `IndexedDB error: ${e}`,
      AsyncStorageError.Type.WebStorageError
    );
  }
}

export default IndexedDBStorage;
