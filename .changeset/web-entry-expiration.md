---
"@react-native-async-storage/async-storage": minor
---

Add expiration support to the web (IndexedDB) storage. `setItem` and `setMany` now accept an optional `expiresIn` time-to-live in milliseconds; expired entries read back as missing (`null` from `getItem`/`getMany`, omitted from `getAllKeys`) and are purged on read. The IndexedDB schema is upgraded to v2, migrating legacy plain-string records as non-expiring entries.
