import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";

export const PREFIX = Object.freeze({
  migrationMarkerKey: "__notes_prefix_migration__:v1",
  draftLegacyPrefix: "draft:",
  draftCurrentPrefix: "draft:v2:",
  attachmentIndexLegacyKey: "attachments:index",
  attachmentIndexCurrentKey: "attachments:v2:index",
  attachmentBlobLegacyPrefix: "attachment:blob:",
  attachmentBlobCurrentPrefix: "attachment:v2:blob:",
});

export function utf8ByteLength(value) {
  return Buffer.byteLength(
    value === null || value === undefined ? "" : String(value),
    "utf8"
  );
}

export function utf8BytesEqual(left, right) {
  return Buffer.from(String(left ?? ""), "utf8").equals(
    Buffer.from(String(right ?? ""), "utf8")
  );
}

export class MemoryKeyValueStore {
  constructor(entries = []) {
    this.entries = new Map(entries);
  }

  async getItem(key) {
    return this.entries.has(key) ? this.entries.get(key) : null;
  }

  async setItem(key, value) {
    this.entries.set(key, value);
  }

  async removeItem(key) {
    this.entries.delete(key);
  }

  async getMany(keys) {
    return Object.fromEntries(
      keys.map((key) => [key, this.entries.get(key) ?? null])
    );
  }

  async setMany(entries) {
    for (const [key, value] of Object.entries(entries)) {
      this.entries.set(key, value);
    }
  }

  async removeMany(keys) {
    for (const key of keys) {
      this.entries.delete(key);
    }
  }

  async getAllKeys() {
    return [...this.entries.keys()];
  }

  async clear() {
    this.entries.clear();
  }

  byteSize() {
    let total = 0;
    for (const [key, value] of this.entries) {
      total += utf8ByteLength(key) + utf8ByteLength(value);
    }
    return total;
  }
}

function classification(domain, role, generation, logicalId, canonicalKey) {
  return {
    domain,
    role,
    generation,
    scheme: `${domain}:${role}:${generation}`,
    logicalId,
    canonicalKey,
  };
}

export function classifyKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    return null;
  }

  if (key === PREFIX.migrationMarkerKey) {
    return classification("system", "marker", "v1", null, key);
  }

  if (key.startsWith(PREFIX.draftCurrentPrefix)) {
    const logicalId = key.slice(PREFIX.draftCurrentPrefix.length);
    if (logicalId) {
      return classification("draft", "record", "v2", logicalId, key);
    }
  }

  if (key.startsWith(PREFIX.draftLegacyPrefix)) {
    const logicalId = key.slice(PREFIX.draftLegacyPrefix.length);
    if (logicalId) {
      return classification(
        "draft",
        "record",
        "legacy",
        logicalId,
        `${PREFIX.draftCurrentPrefix}${logicalId}`
      );
    }
  }

  if (key === PREFIX.attachmentIndexCurrentKey) {
    return classification("attachment", "index", "v2", "index", key);
  }

  if (key === PREFIX.attachmentIndexLegacyKey) {
    return classification(
      "attachment",
      "index",
      "legacy",
      "index",
      PREFIX.attachmentIndexCurrentKey
    );
  }

  if (key.startsWith(PREFIX.attachmentBlobCurrentPrefix)) {
    const logicalId = key.slice(PREFIX.attachmentBlobCurrentPrefix.length);
    if (logicalId) {
      return classification("attachment", "blob", "v2", logicalId, key);
    }
  }

  if (key.startsWith(PREFIX.attachmentBlobLegacyPrefix)) {
    const logicalId = key.slice(PREFIX.attachmentBlobLegacyPrefix.length);
    if (logicalId) {
      return classification(
        "attachment",
        "blob",
        "legacy",
        logicalId,
        `${PREFIX.attachmentBlobCurrentPrefix}${logicalId}`
      );
    }
  }

  return classification("unknown", "unknown", "unknown", null, key);
}

export function buildKeyGroups(keys) {
  const groups = new Map();

  for (const key of keys) {
    const current =
      classifyKey(key) ??
      classification("unknown", "unknown", "unknown", null, key);
    let groupId;

    if (current.domain === "draft") {
      groupId = `draft:${current.logicalId}`;
    } else if (current.domain === "attachment" && current.role === "blob") {
      groupId = `attachment-blob:${current.logicalId}`;
    } else if (current.domain === "attachment" && current.role === "index") {
      groupId = "attachment-index";
    } else if (current.domain === "system") {
      groupId = `system:${current.role}:${key}`;
    } else {
      groupId = `unknown:${key}`;
    }

    let group = groups.get(groupId);
    if (!group) {
      group = {
        id: groupId,
        domain: current.domain,
        role: current.role,
        logicalId: current.logicalId,
        keys: [],
        classifications: [],
      };
      groups.set(groupId, group);
    }

    group.keys.push(key);
    group.classifications.push(current);
  }

  return [...groups.values()].map((group) => ({
    ...group,
    canonicalKey: group.classifications[0].canonicalKey,
  }));
}

function parseJsonObject(value, fallback) {
  if (typeof value !== "string") {
    return fallback;
  }
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function recordTimestamp(value) {
  const parsed = parseJsonObject(value, null);
  const timestamp = Number(parsed?.updatedAt);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function latestWriteSequence(logs, key, logicalId) {
  let latest = 0;
  for (const log of logs ?? []) {
    if (!log || !["set", "setMany", "write"].includes(log.op)) {
      continue;
    }
    const sequence = Number(log.sequence) || 0;
    if (log.key === key) {
      latest = Math.max(latest, sequence);
    }
    if (
      logicalId !== null &&
      logicalId !== undefined &&
      String(log.logicalId ?? "") === String(logicalId)
    ) {
      latest = Math.max(latest, sequence);
    }
  }
  return latest;
}

export function alignGroupWithLogs(group, logs = []) {
  const writeSequenceByKey = Object.fromEntries(
    group.keys.map((key) => [key, 0])
  );
  const modules = new Set();
  const loggedLogicalIds = new Set();

  for (const log of logs) {
    if (!log || typeof log !== "object") {
      continue;
    }

    const keyMatches =
      typeof log.key === "string" && group.keys.includes(log.key);
    const logicalMatches =
      group.logicalId !== null &&
      group.logicalId !== undefined &&
      log.logicalId !== undefined &&
      String(log.logicalId) === String(group.logicalId);

    if (!keyMatches && !logicalMatches) {
      continue;
    }

    if (log.module) {
      modules.add(String(log.module));
    }
    if (log.logicalId !== undefined) {
      loggedLogicalIds.add(String(log.logicalId));
    }

    if (["set", "setMany", "write"].includes(log.op)) {
      const sequence = Number(log.sequence) || 0;
      if (keyMatches) {
        writeSequenceByKey[log.key] = Math.max(
          writeSequenceByKey[log.key] ?? 0,
          sequence
        );
      }
      if (logicalMatches) {
        for (const key of group.keys) {
          writeSequenceByKey[key] = Math.max(
            writeSequenceByKey[key] ?? 0,
            sequence
          );
        }
      }
    }
  }

  return {
    modules: [...modules].sort(),
    loggedLogicalIds: [...loggedLogicalIds].sort(),
    writeSequenceByKey,
    crossPrefixEvidence: group.keys.length > 1 || loggedLogicalIds.size > 0,
  };
}

export async function diagnoseStorage(storage, logs = []) {
  const keys = await storage.getAllKeys();
  const schemeCounts = {};
  const groups = buildKeyGroups(keys).map((group) => ({
    ...group,
    evidence: alignGroupWithLogs(group, logs),
  }));

  for (const key of keys) {
    const current = classifyKey(key);
    const scheme = current?.scheme ?? "unknown:unknown:unknown";
    schemeCounts[scheme] = (schemeCounts[scheme] ?? 0) + 1;
  }

  const aliasGroups = groups.filter(
    (group) =>
      group.keys.length > 1 &&
      (group.domain === "draft" || group.domain === "attachment")
  );

  return {
    totalKeys: keys.length,
    keys,
    schemeCounts,
    groups,
    aliasGroups,
    logEventCount: logs.length,
  };
}

export async function measureStorageBytes(storage) {
  const keys = await storage.getAllKeys();
  const values = await storage.getMany(keys);
  return keys.reduce(
    (total, key) => total + utf8ByteLength(key) + utf8ByteLength(values[key]),
    0
  );
}

function chooseGroupWinner(group, valuesByKey, logs) {
  const candidates = group.keys.map((key) => {
    const current = classifyKey(key);
    const value = valuesByKey[key] ?? null;
    return {
      key,
      value,
      timestamp: recordTimestamp(value),
      writeSequence: latestWriteSequence(logs, key, group.logicalId),
      generationRank:
        current?.generation === "v2"
          ? 2
          : current?.generation === "legacy"
            ? 1
            : 0,
    };
  });

  candidates.sort((left, right) => {
    return (
      right.timestamp - left.timestamp ||
      right.writeSequence - left.writeSequence ||
      right.generationRank - left.generationRank ||
      left.key.localeCompare(right.key)
    );
  });

  return candidates[0];
}

function normalizeAttachmentIndex(value) {
  const parsed = parseJsonObject(value, null);
  if (!parsed || !Array.isArray(parsed.entries)) {
    return { value, changed: false };
  }

  let changed = false;
  for (const entry of parsed.entries) {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string") {
      continue;
    }

    const canonicalBlobKey = `${PREFIX.attachmentBlobCurrentPrefix}${entry.id}`;
    if (entry.blobKey === canonicalBlobKey) {
      continue;
    }

    const classified =
      typeof entry.blobKey === "string" ? classifyKey(entry.blobKey) : null;
    if (
      entry.blobKey === null ||
      entry.blobKey === undefined ||
      classified?.domain === "attachment"
    ) {
      entry.blobKey = canonicalBlobKey;
      changed = true;
    }
  }

  if (parsed.schemaVersion !== 2) {
    parsed.schemaVersion = 2;
    changed = true;
  }

  return { value: JSON.stringify(parsed), changed };
}

export async function reconcilePrefixes(storage, options = {}) {
  const startedAt = performance.now();
  const logs = options.logs ?? [];
  const beforeBytes = Number.isFinite(options.beforeBytes)
    ? options.beforeBytes
    : await measureStorageBytes(storage);

  const markerValue = await storage.getItem(PREFIX.migrationMarkerKey);
  if (markerValue === "1" && options.force !== true) {
    const afterBytes = await measureStorageBytes(storage);
    return {
      status: "already-migrated",
      durationMs: performance.now() - startedAt,
      beforeBytes,
      afterBytes,
      sizeRatio: beforeBytes > 0 ? afterBytes / beforeBytes : 1,
      groupReports: [],
    };
  }

  const diagnosis = await diagnoseStorage(storage, logs);
  const groupReports = [];
  let canonicalizedGroups = 0;
  let removedPhysicalKeys = 0;
  let rewrittenAttachmentIndexes = 0;

  for (const group of diagnosis.groups) {
    if (group.domain === "system" || group.domain === "unknown") {
      continue;
    }

    const valuesByKey = await storage.getMany(group.keys);
    const winner = chooseGroupWinner(group, valuesByKey, logs);
    let winnerValue = winner.value ?? "";
    let indexRewritten = false;

    if (group.domain === "attachment" && group.role === "index") {
      const normalized = normalizeAttachmentIndex(winnerValue);
      winnerValue = normalized.value;
      indexRewritten = normalized.changed;
      if (indexRewritten) {
        rewrittenAttachmentIndexes += 1;
      }
    }

    if (valuesByKey[group.canonicalKey] !== winnerValue) {
      await storage.setItem(group.canonicalKey, winnerValue);
      canonicalizedGroups += 1;
    }

    const removedKeys = [];
    for (const key of group.keys) {
      if (key !== group.canonicalKey) {
        await storage.removeItem(key);
        removedKeys.push(key);
        removedPhysicalKeys += 1;
      }
    }

    groupReports.push({
      id: group.id,
      domain: group.domain,
      role: group.role,
      canonicalKey: group.canonicalKey,
      winnerKey: winner.key,
      winnerBytes: utf8ByteLength(winnerValue),
      removedKeys,
      indexRewritten,
    });
  }

  await storage.setItem(PREFIX.migrationMarkerKey, "1");
  const afterBytes = await measureStorageBytes(storage);

  return {
    status: "migrated",
    durationMs: performance.now() - startedAt,
    beforeBytes,
    afterBytes,
    sizeRatio: beforeBytes > 0 ? afterBytes / beforeBytes : 1,
    canonicalizedGroups,
    removedPhysicalKeys,
    rewrittenAttachmentIndexes,
    aliasGroupsDetected: diagnosis.aliasGroups.length,
    schemeCounts: diagnosis.schemeCounts,
    groupReports,
  };
}

export function createPrefixView(storage, options = {}) {
  const style = options.style ?? "canonical";

  const canonicalizeKey = (key) => classifyKey(key)?.canonicalKey ?? key;

  const presentKey = (canonicalKey) => {
    if (style !== "legacy") {
      return canonicalKey;
    }
    if (canonicalKey.startsWith(PREFIX.draftCurrentPrefix)) {
      return (
        PREFIX.draftLegacyPrefix +
        canonicalKey.slice(PREFIX.draftCurrentPrefix.length)
      );
    }
    if (canonicalKey.startsWith(PREFIX.attachmentBlobCurrentPrefix)) {
      return (
        PREFIX.attachmentBlobLegacyPrefix +
        canonicalKey.slice(PREFIX.attachmentBlobCurrentPrefix.length)
      );
    }
    if (canonicalKey === PREFIX.attachmentIndexCurrentKey) {
      return PREFIX.attachmentIndexLegacyKey;
    }
    return canonicalKey;
  };

  return {
    style,
    async getItem(key) {
      return storage.getItem(canonicalizeKey(key));
    },

    async setItem(key, value) {
      await storage.setItem(canonicalizeKey(key), value);
    },

    async removeItem(key) {
      await storage.removeItem(canonicalizeKey(key));
    },

    async getMany(keys) {
      const canonicalKeys = [...new Set(keys.map(canonicalizeKey))];
      const values = await storage.getMany(canonicalKeys);
      return Object.fromEntries(
        keys.map((key) => [key, values[canonicalizeKey(key)] ?? null])
      );
    },

    async setMany(entries) {
      const canonicalEntries = {};
      for (const [key, value] of Object.entries(entries)) {
        canonicalEntries[canonicalizeKey(key)] = value;
      }
      await storage.setMany(canonicalEntries);
    },

    async removeMany(keys) {
      await storage.removeMany([...new Set(keys.map(canonicalizeKey))]);
    },

    async getAllKeys() {
      const rawKeys = await storage.getAllKeys();
      return [
        ...new Set(rawKeys.map((key) => presentKey(canonicalizeKey(key)))),
      ];
    },

    async clear() {
      await storage.clear();
    },
  };
}

export async function buildAttachmentCleanupPlan(storage, options = {}) {
  const diagnosis = await diagnoseStorage(storage, options.logs ?? []);
  const referencedBlobIds = new Set();
  const referencedBlobKeys = new Set();

  for (const indexKey of [
    PREFIX.attachmentIndexCurrentKey,
    PREFIX.attachmentIndexLegacyKey,
  ]) {
    const index = parseJsonObject(await storage.getItem(indexKey), null);
    if (!index || !Array.isArray(index.entries)) {
      continue;
    }

    for (const entry of index.entries) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      if (typeof entry.id === "string") {
        referencedBlobIds.add(entry.id);
      }
      if (typeof entry.blobKey === "string") {
        referencedBlobKeys.add(entry.blobKey);
        const classified = classifyKey(entry.blobKey);
        if (classified?.logicalId) {
          referencedBlobIds.add(classified.logicalId);
        }
      }
    }
  }

  const deleteKeys = [];
  const protectedKeys = [];
  const unclassifiedKeys = [];
  const attachmentBlobKeys = [];

  for (const key of diagnosis.keys) {
    const current = classifyKey(key);
    if (current.domain === "attachment" && current.role === "blob") {
      attachmentBlobKeys.push(key);
      if (
        referencedBlobIds.has(current.logicalId) ||
        referencedBlobKeys.has(key)
      ) {
        protectedKeys.push(key);
      } else {
        deleteKeys.push(key);
      }
    } else if (current.domain === "unknown") {
      unclassifiedKeys.push(key);
      protectedKeys.push(key);
    } else {
      protectedKeys.push(key);
    }
  }

  return {
    deleteKeys,
    protectedKeys,
    unclassifiedKeys,
    attachmentBlobKeys,
    referencedBlobIds: [...referencedBlobIds].sort(),
    referencedBlobKeys: [...referencedBlobKeys].sort(),
  };
}

export async function cleanAttachments(storage, options = {}) {
  const plan = await buildAttachmentCleanupPlan(storage, options);
  if (!options.dryRun) {
    await storage.removeMany(plan.deleteKeys);
  }
  const remainingKeys = await storage.getAllKeys();
  return {
    ...plan,
    dryRun: options.dryRun === true,
    removedCount: options.dryRun === true ? 0 : plan.deleteKeys.length,
    remainingKeys,
  };
}
