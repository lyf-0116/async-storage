package tests

import org.asyncstorage.shared_storage.PlatformContext
import org.asyncstorage.shared_storage.SharedStorage
import org.asyncstorage.shared_storage.SharedStorageImpl
import org.asyncstorage.shared_storage.database.DatabaseFiles
import org.asyncstorage.shared_storage.database.StorageDao
import org.asyncstorage.shared_storage.database.ofInMemory
import org.asyncstorage.shared_storage.inMemoryStorageDatabase
import org.asyncstorage.shared_storage.sharedStorageInMemory

actual open class TestRunner actual constructor()

actual class StorageUtils actual constructor() {
    private val storages = mutableListOf<SharedStorage>()

    actual fun getStorage(): SharedStorage {
        return sharedStorageInMemory(PlatformContext.Instance).also { storages.add(it) }
    }

    actual internal fun getStorage(wrapDao: (StorageDao) -> StorageDao): SharedStorage {
        val db = inMemoryStorageDatabase()
        return SharedStorageImpl(db, DatabaseFiles.ofInMemory(), wrapDao(db.storageDao()))
            .also { storages.add(it) }
    }

    actual fun cleanup() {
        storages.forEach { (it as SharedStorageImpl).database.close() }
        storages.clear()
    }
}
