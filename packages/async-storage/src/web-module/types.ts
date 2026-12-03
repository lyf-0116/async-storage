/**
 * Value persisted for a single key, carrying the timestamp at which it
 * becomes stale. `expiresAt` is an absolute epoch time in milliseconds, or
 * `null` when the entry never expires.
 */
export interface StorageEntry {
  value: string | null;
  expiresAt: number | null;
}

/**
 * Entry requested to be written, optionally carrying an absolute expiration
 * timestamp in milliseconds.
 */
export interface StorageEntryInput {
  key: string;
  value: string | null;
  expiresAt?: number | null;
}

/**
 * Entry read back from storage. Expired entries are reported with a `null`
 * value regardless of their persisted payload.
 */
export interface StorageEntryResult {
  key: string;
  value: string | null;
}

/**
 * Returns the absolute expiration timestamp for a write operation, or `null`
 * when the entry should never expire.
 */
export function resolveExpiresAt(options?: {
  expiresIn?: number;
}): number | null {
  if (options?.expiresIn == null) {
    return null;
  }
  return Date.now() + options.expiresIn;
}

/**
 * Tells whether an entry has already expired. Entries without an expiration
 * timestamp never expire, and legacy payloads are treated as non-expiring.
 */
export function isExpired(entry: unknown, now: number = Date.now()): boolean {
  if (!isStorageEntry(entry)) {
    return false;
  }
  return entry.expiresAt !== null && entry.expiresAt <= now;
}

/**
 * Normalizes a persisted payload into a {@link StorageEntry}. Legacy v1
 * databases stored plain strings, which are treated as non-expiring entries.
 */
export function toStorageEntry(persisted: unknown): StorageEntry {
  if (isStorageEntry(persisted)) {
    return persisted;
  }
  return { value: (persisted as string | null) ?? null, expiresAt: null };
}

function isStorageEntry(value: unknown): value is StorageEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "value" in value &&
    "expiresAt" in value &&
    (typeof (value as StorageEntry).expiresAt === "number" ||
      (value as StorageEntry).expiresAt === null)
  );
}
