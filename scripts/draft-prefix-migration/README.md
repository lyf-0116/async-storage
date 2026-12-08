# Draft Prefix Migration Verification

This directory contains a dependency-free reference fix and executable acceptance harness for the
upgrade failure where draft data and attachment indexes use different prefix generations.

The checked-out Async Storage repository does not contain the offline-notes application modules.
The harness therefore models the same key-value boundary used by `createAsyncStorage(databaseName)`
and the legacy default storage: string keys, string values, key enumeration, batch reads, and
removal. The migration core only depends on that small asynchronous storage shape.

## Run

```bash
node scripts/draft-prefix-migration/verify.mjs
```

The same command is exposed as an npm script:

```bash
npm run verify:draft-prefix-migration
```

The default run executes 500 deterministic upgrade rounds and 100 fresh-install checks. Set
`MIGRATION_ROUNDS` to change the upgrade count and `FRESH_ROUNDS` to change the fresh-install count.
A machine-readable report is written to `artifacts/draft-prefix-migration-report.json`.

## Prefix model

| Data             | Legacy spelling                 | Canonical spelling        |
| ---------------- | ------------------------------- | ------------------------- |
| Draft            | `draft:<id>`                    | `draft:v2:<id>`           |
| Attachment index | `attachments:index`             | `attachments:v2:index`    |
| Attachment blob  | `attachment:blob:<id>`          | `attachment:v2:blob:<id>` |
| Migration marker | `__notes_prefix_migration__:v1` | same                      |

`classifyKey` uses longest-prefix matching, so `draft:v2:<id>` is not mistaken for a legacy draft
whose ID begins with `v2:`.

## Fix behavior

1. Enumerate every physical key and classify it by module, role, and prefix generation.
2. Group legacy and versioned keys that identify the same draft, attachment blob, or attachment
   index.
3. Align groups with read/write logs and use the latest persisted `updatedAt`, then write sequence
   as the winner when timestamps are tied.
4. Canonicalize the winning bytes to the versioned key without retaining a second payload copy.
   The non-canonical alias is removed only after the canonical write succeeds.
5. Normalize attachment index `blobKey` values to the canonical attachment blob keys.
6. Expose legacy and versioned views over the same canonical store. A legacy caller still uses
   `draft:<id>` and receives the exact canonical bytes; a versioned caller uses `draft:v2:<id>`.
7. Clean attachments only from an explicit attachment ownership plan. Draft, index, migration, and
   unknown keys are protected; unknown keys fail closed and are never deleted.

The migration is idempotent. A completed run writes the one-byte marker `1`; a later run returns
`already-migrated` without rewriting data.

## Integration with Async Storage

The existing entry shape stays unchanged:

```ts
import { createAsyncStorage } from "@react-native-async-storage/async-storage";

const notesStorage = createAsyncStorage("offline-notes");
```

Pass an `AsyncStorage` instance to `reconcilePrefixes` before the draft list or editor reads data
after an upgrade. Create a legacy-compatible view for the modules that still build old prefixes and
a versioned view for the current module. Do not replace `getLegacyStorage()` or remove the legacy
native/web paths; those callers remain supported.

Attachment cleanup should call `cleanAttachments(notesStorage)` (or first call
`buildAttachmentCleanupPlan(notesStorage)` for a dry run) instead of enumerating all keys and
removing every key absent from an attachment list.

## Budgets checked by the harness

- 500 randomized mixed old/new-device upgrades complete with byte-identical draft reads from both
  prefix views and intact drafts after attachment cleanup.
- The deterministic first-launch workload of 500 dual-prefix drafts and 200 attachments measures
  migration wall time; the acceptance target is `2500ms`, with `3200ms` as the concession.
- Logical storage volume is counted as UTF-8 key and value bytes before and after migration. The
  target ratio is `1.1`; the hard rejection ratio is `1.3`.
