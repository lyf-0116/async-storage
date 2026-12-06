package tests

import org.asyncstorage.shared_storage.SharedStorage
import org.asyncstorage.shared_storage.database.StorageDao

expect open class TestRunner()

expect class StorageUtils() {
    fun getStorage(): SharedStorage

    /** Returns a storage whose DAO is wrapped by [wrapDao], to simulate failures in tests. */
    internal fun getStorage(wrapDao: (StorageDao) -> StorageDao): SharedStorage

    fun cleanup()
}
