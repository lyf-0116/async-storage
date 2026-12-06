package org.asyncstorage.shared_storage

import co.touchlab.kermit.Logger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.asyncstorage.shared_storage.database.DatabaseFiles
import org.asyncstorage.shared_storage.database.StorageDao
import org.asyncstorage.shared_storage.database.StorageDatabase
import org.asyncstorage.shared_storage.database.StorageEntry

/**
 * Default implementation of [SharedStorage] interface.
 *
 * All mutating operations ([setValues], [removeValues], [clear]) are serialized on a single write
 * queue, so storage instances opened for the same database name cannot interleave writes.
 * [clear] acts as a barrier in that queue: a write that was enqueued before [clear] completed, but
 * has not run yet, is dropped with [StorageException.WriteDroppedException] instead of landing on
 * an already-cleared database. Writes enqueued after [clear] completed proceed normally.
 *
 * If a batch [setValues] fails partway through, the keys that actually persisted are read back
 * while the write queue is still held (so a [clear] cannot slip in and empty the database first)
 * and reported via [StorageException.PartialWriteException.persistedKeys].
 *
 * Storage always returns entries that were requested - if requested `key` is not in database
 * the result is not omitted and Entry(`key`, null) is returned.
 *
 * Note about [getValuesFlow]: Since SQLite database trigger notifications only on table level, not
 * row level, non-observed requested keys will trigger emits. Therefor, flow returned has
 * .distinctUntilChanged to mimic row level update.
 */
internal class SharedStorageImpl(
    val database: StorageDatabase,
    files: DatabaseFiles,
    dao: StorageDao = database.storageDao(),
) : SharedStorage {

    private val storage = dao
    private val log = Logger.withTag("AsyncStorage:${files.databaseName}")

    /** Serializes all mutating operations on this storage. */
    private val writeQueue = Mutex()

    /**
     * Bumped every time [clear] finishes. A write snapshots the epoch when it is enqueued and
     * compares it once it reaches the head of [writeQueue] - a mismatch means a [clear] ran in
     * between and the write must be dropped.
     */
    private var clearEpoch = 0L

    /** Guards [clearEpoch]; never held while acquiring [writeQueue]. */
    private val epochLock = Mutex()

    init {
        log.i { "Storage opened at ${files.directoryAbsolutePath}" }
    }

    override suspend fun getValues(keys: List<String>): List<Entry> =
        catchStorageException(log) { storage.getValues(keys).toRequestedEntry(keys) }

    override fun getValuesFlow(keys: List<String>): Flow<List<Entry>> =
        storage
            .getValuesFlow(keys)
            .map { list -> list.toRequestedEntry(keys) }
            .distinctUntilChanged()
            .catchStorageException(log)

    override suspend fun setValues(entries: List<Entry>): List<Entry> =
        catchStorageException(log) {
            enqueueWrite {
                val values = entries.map(Entry::toStorageEntry)
                try {
                    storage.setValuesAndGet(values).toRequestedEntry(entries.map { it.key })
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Throwable) {
                    throw reportPartialWrite(values, e)
                }
            }
        }

    override suspend fun removeValues(keys: List<String>) =
        catchStorageException(log) { enqueueWrite { storage.removeValues(keys) } }

    override suspend fun getKeys(): List<String> = catchStorageException(log) { storage.getKeys() }

    override fun getKeysFlow(): Flow<List<String>> =
        storage.getKeysFlow().catchStorageException(log)

    override suspend fun clear() =
        catchStorageException(log) {
            writeQueue.withLock {
                storage.clear()
                // Barrier: writes that were enqueued before this point but are still waiting
                // in the queue observe the bumped epoch and are dropped instead of landing
                // on the cleared database.
                epochLock.withLock { clearEpoch += 1 }
                Unit
            }
        }

    private suspend fun currentEpoch(): Long = epochLock.withLock { clearEpoch }

    /**
     * Runs [block] inside the single write queue. If a [clear] completed after the operation was
     * enqueued, the operation is dropped with [StorageException.WriteDroppedException] and [block]
     * never runs.
     */
    private suspend fun <T> enqueueWrite(block: suspend () -> T): T {
        val enqueuedEpoch = currentEpoch()
        return writeQueue.withLock {
            if (currentEpoch() != enqueuedEpoch) {
                throw StorageException.WriteDroppedException(
                    message = "Write dropped: storage was cleared after the write was enqueued",
                    cause = null,
                )
            }
            block()
        }
    }

    /**
     * Reads back which keys of a failed batch actually persisted, while the write queue is still
     * held, so a concurrent [clear] cannot empty the database before the read. Falls back to the
     * original error if the read-back itself fails.
     */
    private suspend fun reportPartialWrite(
        values: List<StorageEntry>,
        cause: Throwable
    ): StorageException {
        val keys = values.map { it.key }
        val persistedKeys =
            try {
                storage.getValues(keys).map { it.key }
            } catch (e: CancellationException) {
                throw e
            } catch (readBackError: Throwable) {
                log.w(throwable = readBackError) {
                    "Failed to read back persisted keys after partial write"
                }
                return cause.asStorageException(log)
            }

        return StorageException.PartialWriteException(
            message =
                "Batch write failed: ${cause.message}. " +
                    "${persistedKeys.size} of ${keys.size} entries persisted",
            cause = cause,
            persistedKeys = persistedKeys,
        )
    }


    private fun List<StorageEntry>.toRequestedEntry(keys: List<String>): List<Entry> {
        val lookup = associateBy { it.key }
        return keys.map { key ->
            lookup[key]?.toEntry() ?: Entry(key, null)
        }
    }

}
