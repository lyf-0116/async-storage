---
title: Usage
---

# Using Async Storage

The [
`AsyncStorage`](https://github.com/react-native-async-storage/async-storage/blob/main/packages/async-storage/src/AsyncStorage.ts)
interface provides a promise-based API for persistent key-value storage.
It mirrors the Web Storage API, with additional support for batch operations.

**Note:** AsyncStorage only stores strings. To save objects, arrays, or other non-string values, serialize them with
`JSON.stringify` before storing, and use `JSON.parse` when reading them back.

## Scoped storage

Each storage instance has its own isolated data, independent of other instances, based on the name you give it. This is known as **scoped storage**.

!!! warning "Windows and visionOS support"

    Windows and visionOS do not support scoped storages. It falls back to the previous v2 implementation, which provides a single storage per application.

## Creating a storage

Create a new storage instance by calling `createAsyncStorage` with a unique database name:

!!! note "Naming"

    Avoid including file extensions in the database name (like "user.db"). See [Database naming](db-naming.md) for details.

```typescript
import { createAsyncStorage } from "@react-native-async-storage/async-storage";

const userStorage = createAsyncStorage("john");
```

## Using a storage

After creating a storage instance, the storage is ready to use.

### Single item operations

You can store, retrieve, and remove individual keys using `setItem`, `getItem`, and `removeItem`.

Note that:

- `setItem` overwrites the current value if the key already exists.
- `removeItem` does nothing if the key does not exist; it does not throw an error.

```typescript
await userStorage.setItem("username", "doe_john");
// previously stored value is overriden
await userStorage.setItem("username", "john_doe");

let username = await userStorage.getItem("username");
console.log(username); // "john_doe"

await userStorage.removeItem("username");
// does nothing, item is already removed
await userStorage.removeItem("username");

username = await userStorage.getItem("username");
console.log(username); // null
```

### Batch operations

Use batch methods to handle multiple keys at once. These operations are performed atomically: either all changes are
applied, or none if an error occurs.

- `setMany` stores multiple key-value pairs.
- `getMany` retrieves multiple keys at once, returning `null` for any keys that don’t exist.
- `removeMany` deletes multiple keys; non-existing keys are ignored without errors.

```typescript
await userStorage.setMany({
  email: "john@example.com",
  age: "30",
});

const data = await userStorage.getMany(["email", "age", "username"]);
console.log(data);
// {
//   email: "john@example.com",
//   age: "30",
//   username: null, // key doesn't exist
// }

// non-existing keys are ignored
await userStorage.removeMany(["email", "age", "not-here"]);
```

### Read all keys

To retrieve all keys currently used in the storage instance, use `getAllKeys`:

```typescript
await userStorage.setMany({
  email: "john@example.com",
  age: "30",
});

const keys = await userStorage.getAllKeys();
console.log(keys); // ["email", "age"]
```

### Expiring entries

Entries can be given a time-to-live with the `expiresIn` option, expressed in milliseconds. Once the
time elapses, the entry is treated as if it was never stored: `getItem` and `getMany` return `null` for
it, and it is omitted from `getAllKeys`. The stale record is also removed from storage on the next read.

```typescript
// Expires one minute from now.
await userStorage.setItem("session", token, { expiresIn: 60_000 });

// The same option applies to every entry written by `setMany`.
await userStorage.setMany(
  { feed: "[]", profile: "{}" },
  { expiresIn: 5 * 60_000 }
);
```

Reads give a consistent answer for expired entries:

- `getItem` resolves to `null`.
- `getMany` keeps the requested key in the returned object, mapped to `null`.
- `getAllKeys` does not include the key.

When `expiresIn` is omitted, the entry is stored indefinitely as before. Expiration is supported by the
web (IndexedDB) implementation; native and legacy implementations accept the option but do not expire
entries.

### Clearing storage

To remove all data from a storage instance, use `clear`:

```typescript
await userStorage.setMany({
  email: "john@example.com",
  age: "30",
});

await userStorage.clear();
const keys = await userStorage.getAllKeys();
console.log(keys); // []
```
