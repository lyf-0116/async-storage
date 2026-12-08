import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import {
  PREFIX,
  MemoryKeyValueStore,
  buildAttachmentCleanupPlan,
  cleanAttachments,
  classifyKey,
  createPrefixView,
  diagnoseStorage,
  reconcilePrefixes,
  utf8ByteLength,
} from "./prefix-migration.mjs";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "../..");
const roundCount = Number(process.env.MIGRATION_ROUNDS || 500);
const freshRoundCount = Number(process.env.FRESH_ROUNDS || 100);
const startupLimitMs = 2500;
const startupConcessionMs = 3200;
const sizeTargetRatio = 1.1;
const sizeHardRatio = 1.3;

function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function randomDraftBody(rng, seedText) {
  const sentence =
    "离线草稿迁移校验：中文正文、English text、数字 20261209 与符号 !@#$%^&*()。";
  let body = sentence;
  while (utf8ByteLength(body) < 2048) {
    body += sentence;
  }
  return `${body}\n${seedText}\n${Math.floor(rng() * 0xffffffff).toString(16)}`;
}

function draftValue(id, body, updatedAt, tag) {
  return JSON.stringify({
    schema: "offline-draft",
    id,
    title: `草稿 ${id}`,
    body,
    updatedAt,
    tag,
  });
}

function attachmentIndexValue(entries, updatedAt, generation) {
  return JSON.stringify({
    schema: "attachment-index",
    schemaVersion: generation === "v2" ? 2 : 1,
    updatedAt,
    entries,
  });
}

function draftKeys(id) {
  return {
    legacy: PREFIX.draftLegacyPrefix + id,
    current: PREFIX.draftCurrentPrefix + id,
  };
}

async function runContractTests() {
  const store = new MemoryKeyValueStore();
  const logs = [];
  let sequence = 0;
  const logEvent = (entry) =>
    logs.push({ sequence: ++sequence, at: sequence, ...entry });
  const id = "contract-draft";
  const keys = draftKeys(id);
  const legacyValue = draftValue(
    id,
    randomDraftBody(mulberry32(11), "contract-old"),
    5000,
    "legacy-newer"
  );
  const currentValue = draftValue(
    id,
    randomDraftBody(mulberry32(12), "contract-new"),
    1000,
    "current-older"
  );

  await store.setItem(keys.legacy, legacyValue);
  await store.setItem(keys.current, currentValue);
  logEvent({
    op: "set",
    module: "legacy-draft-module",
    key: keys.legacy,
    logicalId: id,
  });
  logEvent({
    op: "set",
    module: "versioned-draft-module",
    key: keys.current,
    logicalId: id,
  });

  const diagnosis = await diagnoseStorage(store, logs);
  assert.equal(diagnosis.aliasGroups.length, 1);
  assert.equal(diagnosis.aliasGroups[0].id, `draft:${id}`);

  const migration = await reconcilePrefixes(store, { logs });
  assert.equal(migration.status, "migrated");
  assert.ok(migration.sizeRatio <= sizeTargetRatio);

  const legacyView = createPrefixView(store, { style: "legacy" });
  const currentView = createPrefixView(store, { style: "v2" });
  const legacyBytes = Buffer.from(
    await legacyView.getItem(keys.legacy),
    "utf8"
  );
  const currentBytes = Buffer.from(
    await currentView.getItem(keys.current),
    "utf8"
  );
  const canonicalBytes = Buffer.from(await store.getItem(keys.current), "utf8");
  assert.ok(legacyBytes.equals(currentBytes));
  assert.ok(legacyBytes.equals(canonicalBytes));
  assert.equal(legacyBytes.toString("utf8"), legacyValue);

  const restartedLegacyView = createPrefixView(store, { style: "legacy" });
  const restartedCurrentView = createPrefixView(store, { style: "v2" });
  assert.equal(await restartedLegacyView.getItem(keys.legacy), legacyValue);
  assert.equal(await restartedCurrentView.getItem(keys.current), legacyValue);

  const firstCleanup = await cleanAttachments(store, { logs });
  assert.equal(firstCleanup.removedCount, 0);
  assert.equal(await store.getItem(keys.current), legacyValue);

  const attachmentId = "contract-attachment";
  const attachmentContent = "contract-image-bytes";
  await store.setItem(
    PREFIX.attachmentBlobLegacyPrefix + attachmentId,
    attachmentContent
  );
  await store.setItem(
    PREFIX.attachmentIndexLegacyKey,
    attachmentIndexValue(
      [
        {
          id: attachmentId,
          draftId: id,
          fileName: "contract.jpg",
          mimeType: "image/jpeg",
          size: attachmentContent.length,
          blobKey: PREFIX.attachmentBlobLegacyPrefix + attachmentId,
          updatedAt: 2000,
        },
      ],
      2000,
      "legacy"
    )
  );

  const forcedMigration = await reconcilePrefixes(store, { logs, force: true });
  assert.ok(forcedMigration.rewrittenAttachmentIndexes >= 1);
  assert.equal(
    await store.getItem(PREFIX.attachmentBlobCurrentPrefix + attachmentId),
    attachmentContent
  );
  const normalizedIndex = JSON.parse(
    await store.getItem(PREFIX.attachmentIndexCurrentKey)
  );
  assert.equal(
    normalizedIndex.entries[0].blobKey,
    PREFIX.attachmentBlobCurrentPrefix + attachmentId
  );

  const referencedCleanup = await cleanAttachments(store, { logs });
  assert.equal(referencedCleanup.removedCount, 0);

  const orphanId = "contract-orphan";
  await store.setItem(
    PREFIX.attachmentBlobCurrentPrefix + orphanId,
    "orphan-image"
  );
  const plan = await buildAttachmentCleanupPlan(store);
  assert.deepEqual(plan.deleteKeys, [
    PREFIX.attachmentBlobCurrentPrefix + orphanId,
  ]);

  const orphanCleanup = await cleanAttachments(store);
  assert.equal(orphanCleanup.removedCount, 1);
  assert.equal(
    await store.getItem(PREFIX.attachmentBlobCurrentPrefix + orphanId),
    null
  );
  assert.equal(await store.getItem(keys.current), legacyValue);

  await store.setItem("another-old-module:keep-me", "protected-value");
  const unknownCleanup = await cleanAttachments(store);
  assert.equal(unknownCleanup.removedCount, 0);
  assert.equal(
    await store.getItem("another-old-module:keep-me"),
    "protected-value"
  );
}

async function runRandomRound(round) {
  const rng = mulberry32((0x12345678 ^ Math.imul(round + 1, 0x9e3779b1)) >>> 0);
  const store = new MemoryKeyValueStore();
  const logs = [];
  let sequence = 0;
  let clock = 1000 + round * 100000;
  const logEvent = (entry) =>
    logs.push({ sequence: ++sequence, at: sequence, ...entry });
  const nextUpdatedAt = () => {
    clock += 1;
    return clock;
  };

  const draftCount = 1 + Math.floor(rng() * 24);
  const draftIds = Array.from(
    { length: draftCount },
    (_, index) => `d-${String(index + 1).padStart(4, "0")}`
  );
  const expectedDraft = new Map();

  async function writeDraft(id, generation, tag) {
    const updatedAt = nextUpdatedAt();
    const body = randomDraftBody(rng, `round=${round} draft=${id} tag=${tag}`);
    const value = draftValue(id, body, updatedAt, tag);
    const key =
      generation === "legacy"
        ? PREFIX.draftLegacyPrefix + id
        : PREFIX.draftCurrentPrefix + id;
    const moduleName =
      generation === "legacy"
        ? `draft-legacy-module-${tag}`
        : `draft-versioned-module-${tag}`;
    await store.setItem(key, value);
    logEvent({ op: "set", module: moduleName, key, logicalId: id, updatedAt });
    expectedDraft.set(id, value);
    return value;
  }

  for (const id of draftIds) {
    if (rng() < 0.82) {
      await writeDraft(id, "legacy", "history");
    }
    if (rng() < 0.92) {
      await writeDraft(id, "v2", "history");
    }
    if (rng() < 0.72) {
      await writeDraft(id, rng() < 0.5 ? "legacy" : "v2", "latest-typing");
    } else if (
      !store.entries.has(PREFIX.draftLegacyPrefix + id) &&
      !store.entries.has(PREFIX.draftCurrentPrefix + id)
    ) {
      await writeDraft(id, rng() < 0.5 ? "legacy" : "v2", "initial");
    }

    logEvent({
      op: "get",
      module: "draft-list-legacy-path",
      key: PREFIX.draftLegacyPrefix + id,
      logicalId: id,
    });
    logEvent({
      op: "get",
      module: "draft-editor-versioned-path",
      key: PREFIX.draftCurrentPrefix + id,
      logicalId: id,
    });
  }

  const unrelatedEntries = new Map([
    [
      "settings:app-theme",
      JSON.stringify({ theme: rng() < 0.5 ? "dark" : "light" }),
    ],
    ["cache:home:feed", `cache-${"x".repeat(200 + Math.floor(rng() * 2000))}`],
    ["legacy-module:user-config", JSON.stringify({ keep: true, round })],
    ["notes:old-settings:font-size", String(14 + Math.floor(rng() * 8))],
  ]);

  for (const [key, value] of unrelatedEntries) {
    await store.setItem(key, value);
    logEvent({ op: "set", module: "other-still-used-module", key });
  }

  const attachmentCount = Math.floor(rng() * 16);
  const attachmentIds = Array.from(
    { length: attachmentCount },
    (_, index) => `att-${round}-${index}`
  );
  const attachmentContents = new Map();
  const currentIndexEntries = [];

  for (const attachmentId of attachmentIds) {
    const draftId = draftIds[Math.floor(rng() * draftIds.length)];
    const content = `attachment-bytes:${attachmentId}:${"x".repeat(120 + Math.floor(rng() * 1800))}`;
    attachmentContents.set(attachmentId, content);

    const generations =
      rng() < 0.35 ? ["legacy", "v2"] : [rng() < 0.5 ? "legacy" : "v2"];
    for (const generation of generations) {
      const key =
        generation === "legacy"
          ? PREFIX.attachmentBlobLegacyPrefix + attachmentId
          : PREFIX.attachmentBlobCurrentPrefix + attachmentId;
      await store.setItem(key, content);
      logEvent({
        op: "set",
        module: `attachment-blob-${generation}`,
        key,
        logicalId: attachmentId,
      });
    }

    currentIndexEntries.push({
      id: attachmentId,
      draftId,
      fileName: `${attachmentId}.jpg`,
      mimeType: "image/jpeg",
      size: utf8ByteLength(content),
      blobKey: PREFIX.attachmentBlobCurrentPrefix + attachmentId,
      updatedAt: nextUpdatedAt(),
    });
  }

  await store.setItem(
    PREFIX.attachmentIndexCurrentKey,
    attachmentIndexValue(currentIndexEntries, nextUpdatedAt(), "v2")
  );

  const orphanCount = 1 + Math.floor(rng() * 8);
  const orphanIds = [];
  for (let index = 0; index < orphanCount; index += 1) {
    const orphanId = `orphan-${round}-${index}`;
    orphanIds.push(orphanId);
    const generation = rng() < 0.5 ? "legacy" : "v2";
    const key =
      generation === "legacy"
        ? PREFIX.attachmentBlobLegacyPrefix + orphanId
        : PREFIX.attachmentBlobCurrentPrefix + orphanId;
    await store.setItem(
      key,
      `orphan-image-${orphanId}-${"y".repeat(100 + Math.floor(rng() * 500))}`
    );
  }

  const sizeBefore = store.byteSize();
  const beforeDiagnosis = await diagnoseStorage(store, logs);
  const dualDraftCount = draftIds.filter(
    (id) =>
      store.entries.has(PREFIX.draftLegacyPrefix + id) &&
      store.entries.has(PREFIX.draftCurrentPrefix + id)
  ).length;
  const draftAliasGroups = beforeDiagnosis.aliasGroups.filter(
    (group) => group.domain === "draft"
  );
  assert.equal(
    draftAliasGroups.length,
    dualDraftCount,
    `round ${round}: expected ${dualDraftCount} draft alias groups`
  );
  for (const group of draftAliasGroups) {
    assert.ok(
      group.evidence.crossPrefixEvidence,
      `round ${round}: missing log alignment`
    );
  }

  const migrationStartedAt = performance.now();
  const migration = await reconcilePrefixes(store, {
    logs,
    beforeBytes: sizeBefore,
  });
  const migrationMs = performance.now() - migrationStartedAt;

  assert.equal(
    migration.status,
    "migrated",
    `round ${round}: migration status`
  );
  assert.ok(
    migration.sizeRatio <= sizeTargetRatio,
    `round ${round}: size ratio ${migration.sizeRatio.toFixed(4)} exceeds ${sizeTargetRatio}`
  );
  assert.ok(
    migration.sizeRatio <= sizeHardRatio,
    `round ${round}: hard size ratio ${migration.sizeRatio.toFixed(4)}`
  );

  const legacyView = createPrefixView(store, { style: "legacy" });
  const currentView = createPrefixView(store, { style: "v2" });

  for (const id of draftIds) {
    const keysForDraft = draftKeys(id);
    const legacyBytes = Buffer.from(
      await legacyView.getItem(keysForDraft.legacy),
      "utf8"
    );
    const currentBytes = Buffer.from(
      await currentView.getItem(keysForDraft.current),
      "utf8"
    );
    const canonicalBytes = Buffer.from(
      await store.getItem(keysForDraft.current),
      "utf8"
    );
    const expectedBytes = Buffer.from(expectedDraft.get(id), "utf8");

    assert.ok(
      legacyBytes.equals(currentBytes),
      `round ${round}: ${id} prefix reads differ`
    );
    assert.ok(
      legacyBytes.equals(expectedBytes),
      `round ${round}: ${id} lost winning bytes`
    );
    assert.ok(
      canonicalBytes.equals(expectedBytes),
      `round ${round}: ${id} canonical bytes differ`
    );
  }

  const legacyAllKeys = await legacyView.getAllKeys();
  const currentAllKeys = await currentView.getAllKeys();
  for (const id of draftIds) {
    assert.ok(legacyAllKeys.includes(PREFIX.draftLegacyPrefix + id));
    assert.ok(currentAllKeys.includes(PREFIX.draftCurrentPrefix + id));
  }

  const secondMigration = await reconcilePrefixes(store, { logs });
  assert.equal(
    secondMigration.status,
    "already-migrated",
    `round ${round}: idempotency`
  );
  for (const id of draftIds) {
    assert.equal(
      await store.getItem(PREFIX.draftCurrentPrefix + id),
      expectedDraft.get(id),
      `round ${round}: bytes changed on second migration for ${id}`
    );
  }

  const cleanup = await cleanAttachments(store, { logs });
  assert.equal(
    cleanup.removedCount,
    orphanCount,
    `round ${round}: cleanup candidate count`
  );
  assert.ok(
    cleanup.deleteKeys.every((key) => {
      const current = classifyKey(key);
      return current.domain === "attachment" && current.role === "blob";
    }),
    `round ${round}: cleanup deleted a non-attachment key`
  );

  for (const id of draftIds) {
    assert.equal(
      await store.getItem(PREFIX.draftCurrentPrefix + id),
      expectedDraft.get(id),
      `round ${round}: draft ${id} damaged by attachment cleanup`
    );
  }

  for (const [attachmentId, content] of attachmentContents) {
    assert.equal(
      await store.getItem(PREFIX.attachmentBlobCurrentPrefix + attachmentId),
      content,
      `round ${round}: referenced attachment ${attachmentId} missing`
    );
  }

  for (const [key, value] of unrelatedEntries) {
    assert.equal(
      await store.getItem(key),
      value,
      `round ${round}: protected key ${key} changed`
    );
  }

  const secondCleanup = await cleanAttachments(store, { logs });
  assert.equal(
    secondCleanup.removedCount,
    0,
    `round ${round}: cleanup is not idempotent`
  );

  return {
    round,
    draftCount,
    attachmentCount,
    orphanCount,
    sizeBefore,
    sizeAfter: migration.afterBytes,
    sizeRatio: migration.sizeRatio,
    migrationMs,
    cleanupDeleted: cleanup.removedCount,
  };
}

async function runFreshInstallChecks(count) {
  for (let round = 0; round < count; round += 1) {
    const rng = mulberry32(0x5157 + round);
    const store = new MemoryKeyValueStore();
    for (let index = 0; index < 3; index += 1) {
      const id = `fresh-${round}-${index}`;
      await store.setItem(
        PREFIX.draftCurrentPrefix + id,
        draftValue(
          id,
          randomDraftBody(rng, `fresh-${round}-${index}`),
          index,
          "fresh"
        )
      );
    }
    const report = await reconcilePrefixes(store);
    assert.equal(report.status, "migrated");
    assert.ok(report.sizeRatio <= sizeTargetRatio);
    const view = createPrefixView(store, { style: "v2" });
    for (let index = 0; index < 3; index += 1) {
      const id = `fresh-${round}-${index}`;
      const stored = await store.getItem(PREFIX.draftCurrentPrefix + id);
      assert.equal(await view.getItem(PREFIX.draftCurrentPrefix + id), stored);
    }
  }
  return count;
}

async function createBenchmarkStore(seed) {
  const rng = mulberry32(seed);
  const store = new MemoryKeyValueStore();
  const draftCount = 500;
  const indexEntries = [];

  for (let index = 0; index < draftCount; index += 1) {
    const id = `bench-draft-${String(index).padStart(4, "0")}`;
    const value = draftValue(
      id,
      randomDraftBody(rng, `bench-${seed}-${index}`),
      1000 + index,
      "bench"
    );
    await store.setItem(PREFIX.draftCurrentPrefix + id, value);
    if (index % 2 === 0) {
      await store.setItem(PREFIX.draftLegacyPrefix + id, value);
    }
    indexEntries.push({
      id: `bench-att-${index}`,
      draftId: id,
      fileName: `${index}.jpg`,
      size: 1024,
      blobKey: PREFIX.attachmentBlobCurrentPrefix + `bench-att-${index}`,
      updatedAt: 2000 + index,
    });
    await store.setItem(
      PREFIX.attachmentBlobCurrentPrefix + `bench-att-${index}`,
      `bench-attachment-${index}-${"z".repeat(900)}`
    );
  }

  await store.setItem(
    PREFIX.attachmentIndexCurrentKey,
    attachmentIndexValue(indexEntries, 5000, "v2")
  );
  return store;
}

async function runPerformanceBudget() {
  const measurements = [];
  let benchmarkSizeRatio = 1;
  let benchmarkBeforeBytes = 0;

  for (let iteration = 0; iteration < 3; iteration += 1) {
    const store = await createBenchmarkStore(7000 + iteration);
    const beforeBytes = store.byteSize();
    if (iteration === 0) {
      benchmarkBeforeBytes = beforeBytes;
    }
    const startedAt = performance.now();
    const report = await reconcilePrefixes(store, { beforeBytes });
    const elapsedMs = performance.now() - startedAt;
    measurements.push(Number(elapsedMs.toFixed(3)));
    benchmarkSizeRatio = report.sizeRatio;
  }

  const oldOnlyStore = new MemoryKeyValueStore();
  const oldOnlyCount = 1000;
  const rng = mulberry32(8123);
  for (let index = 0; index < oldOnlyCount; index += 1) {
    const id = `old-only-${String(index).padStart(4, "0")}`;
    await oldOnlyStore.setItem(
      PREFIX.draftLegacyPrefix + id,
      draftValue(
        id,
        randomDraftBody(rng, `old-only-${index}`),
        index,
        "legacy-only"
      )
    );
  }
  const oldOnlyBefore = oldOnlyStore.byteSize();
  const oldOnlyReport = await reconcilePrefixes(oldOnlyStore, {
    beforeBytes: oldOnlyBefore,
  });

  return {
    migrationIterationsMs: measurements,
    maxMigrationMs: Math.max(...measurements),
    startupLimitMs,
    startupConcessionMs,
    benchmarkSizeRatio: Number(benchmarkSizeRatio.toFixed(6)),
    oldOnlySizeRatio: Number(oldOnlyReport.sizeRatio.toFixed(6)),
    sizeTargetRatio,
    sizeHardRatio,
    benchmarkBeforeBytes,
    oldOnlyBeforeBytes: oldOnlyBefore,
  };
}

async function main() {
  console.log(
    "Contract scenarios: prefix identity, byte equality, cleanup ownership, attachment repair"
  );
  await runContractTests();
  console.log("Contract scenarios passed");

  console.log(
    `Running ${roundCount} deterministic upgrade migration rounds...`
  );
  const roundMetrics = [];
  const failures = [];

  for (let round = 1; round <= roundCount; round += 1) {
    try {
      roundMetrics.push(await runRandomRound(round));
    } catch (error) {
      failures.push({ round, message: error.message, stack: error.stack });
      console.error(`Round ${round} failed: ${error.message}`);
      if (failures.length >= 10) {
        break;
      }
    }
    if (round % 50 === 0) {
      console.log(`Completed ${round}/${roundCount} rounds`);
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `${failures.length} migration rounds failed: ${failures[0].message}`
    );
  }

  console.log(`Running ${freshRoundCount} fresh-install checks...`);
  const freshPassed = await runFreshInstallChecks(freshRoundCount);

  console.log(
    "Measuring first-launch migration time and storage size budget..."
  );
  const performanceBudget = await runPerformanceBudget();

  const ratios = roundMetrics.map((metric) => metric.sizeRatio);
  const migrationTimes = roundMetrics.map((metric) => metric.migrationMs);
  const summary = {
    passed: true,
    node: process.version,
    rounds: roundMetrics.length,
    freshInstallChecks: freshPassed,
    contractChecks: "passed",
    roundSizeRatio: {
      min: Number(Math.min(...ratios).toFixed(6)),
      max: Number(Math.max(...ratios).toFixed(6)),
      average: Number(
        (ratios.reduce((sum, value) => sum + value, 0) / ratios.length).toFixed(
          6
        )
      ),
    },
    roundMigrationMs: {
      max: Number(Math.max(...migrationTimes).toFixed(3)),
      average: Number(
        (
          migrationTimes.reduce((sum, value) => sum + value, 0) /
          migrationTimes.length
        ).toFixed(3)
      ),
    },
    performanceBudget,
    budgets: {
      startupTargetMs: startupLimitMs,
      startupConcessionMs,
      sizeTargetRatio,
      sizeHardRatio,
    },
  };

  await mkdir(path.join(repositoryRoot, "artifacts"), { recursive: true });
  await writeFile(
    path.join(
      repositoryRoot,
      "artifacts",
      "draft-prefix-migration-report.json"
    ),
    `${JSON.stringify(summary, null, 2)}\n`
  );

  console.log(JSON.stringify(summary, null, 2));

  assert.ok(
    performanceBudget.maxMigrationMs <= startupLimitMs,
    `first-launch migration ${performanceBudget.maxMigrationMs}ms exceeds ${startupLimitMs}ms`
  );
  assert.ok(
    performanceBudget.oldOnlySizeRatio <= sizeTargetRatio,
    `old-only size ratio ${performanceBudget.oldOnlySizeRatio} exceeds ${sizeTargetRatio}`
  );
  assert.ok(
    performanceBudget.benchmarkSizeRatio <= sizeHardRatio,
    `benchmark size ratio ${performanceBudget.benchmarkSizeRatio} exceeds hard limit ${sizeHardRatio}`
  );

  console.log(
    `PASS: ${roundMetrics.length} upgrade rounds, ${freshPassed} fresh checks, ` +
      `max migration ${performanceBudget.maxMigrationMs}ms, max round size ratio ${summary.roundSizeRatio.max}`
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
