---
"@react-native-async-storage/async-storage": patch
---

Serialize writes per database on a single native queue and make `clear` a barrier: writes enqueued behind a clear are dropped with a distinguishable `WriteDroppedError` instead of landing on the cleared database. Batch writes that fail midway now report the keys that actually persisted via `PartialWriteError.persistedKeys`, read back while the write queue is still held.
