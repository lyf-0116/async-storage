package tests

import org.asyncstorage.shared_storage.SharedStorage
import org.asyncstorage.shared_storage.SharedStorageImpl
import org.asyncstorage.shared_storage.database.DatabaseFiles
import org.asyncstorage.shared_storage.database.StorageDao
import org.asyncstorage.shared_storage.database.ofInMemory
import org.asyncstorage.shared_storage.inMemoryStorageDatabase
import org.asyncstorage.shared_storage.sharedStorageInMemory
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import kotlin.test.Ignore

@Ignore("Do not run this as test itself")
@RunWith(RobolectricTestRunner::class) actual open class TestRunner actual constructor()

actual class StorageUtils actual constructor() {
    private val storages = mutableListOf<SharedStorage>()

    actual fun getStorage(): SharedStorage {
        return sharedStorageInMemory(RuntimeEnvironment.getApplication()).also { storages.add(it) }
    }

    actual internal fun getStorage(wrapDao: (StorageDao) -> StorageDao): SharedStorage {
        val db = inMemoryStorageDatabase(RuntimeEnvironment.getApplication())
        return SharedStorageImpl(db, DatabaseFiles.ofInMemory(), wrapDao(db.storageDao()))
            .also { storages.add(it) }
    }

    actual fun cleanup() {
        storages.forEach { (it as SharedStorageImpl).database.close() }
        storages.clear()
    }
}
