import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AppDb,
  buildLegacyV0Aad,
  buildWorkspaceV1Aad,
  computeHintLast4,
  computeSecretFingerprint,
  connectorSecrets,
  createAppDb,
  createProject,
  decryptSecret,
  encryptSecret,
  getVaultStatus,
  listProjects,
  markSecretVerified,
  PERCA_MIGRATIONS_DIR,
  readDecryptedConnectorSecret,
  removeConnectorSecret,
  resolveVaultMasterKey,
  rotateConnectorSecretToV1,
  rotateWorkspaceKek,
  rotateWorkspaceSecretsToV1,
  sanitizeAgentOutput,
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
  upsertConnectorSecret,
  VAULT_KEY_VERSION_LEGACY,
  VAULT_KEY_VERSION_V1,
  VaultError,
  VaultUnavailableError,
} from "../src/index.js";
import {
  createPgTestHarness,
  type PgTestHarness,
} from "../src/testing/pg-harness.js";
import {
  must,
  seedWorkspaces,
  WS_ALPHA,
  WS_BETA,
  waitForPgLockWait,
} from "./helpers/m2a-fixtures.js";

const TEST_KEK_HEX_1 = "11".repeat(32);
const TEST_KEK_HEX_2 = "22".repeat(32);
const TEST_KEK_B64 = Buffer.from(TEST_KEK_HEX_1, "hex").toString("base64");

describe("M2b — Encrypted Postgres BYOK Vault (Postgres 16)", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let tmpRoot: string;

  beforeAll(async () => {
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "perca-m2b-vault-"));
  });

  beforeEach(async () => {
    await harness.resetTables();
    await seedWorkspaces(db);
  });

  afterAll(async () => {
    await harness.teardown();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("roundtrips key_version = 1 secrets with workspace-scoped AAD, upsert, verify, and delete", async () => {
    const token1 = "treg_live_alpha_secret_token_9876543210";
    const env = { PERCA_VAULT_KEY: TEST_KEK_HEX_1 };

    const saved = await saveConnectorSecret(
      db,
      WS_ALPHA,
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: token1 },
      { env },
    );

    expect(saved.workspaceId).toBe(WS_ALPHA);
    expect(saved.secretKey).toBe(TREG_SECRET_KEY);
    expect(saved.provider).toBe(TREG_PROVIDER);
    expect(saved.keyVersion).toBe(VAULT_KEY_VERSION_V1);
    expect(saved.hintLast4).toBe("3210");
    expect(saved.fingerprintPrefix).toBe(
      computeSecretFingerprint(token1).slice(0, 12),
    );
    expect(saved.lastVerifiedAt).toBeNull();
    // Metadata NEVER leaks plaintext or ciphertext fields
    const savedJson = JSON.stringify(saved);
    expect(savedJson).not.toContain(token1);
    expect(savedJson).not.toContain("ciphertextB64");
    expect(savedJson).not.toContain("ivB64");
    expect(savedJson).not.toContain("authTagB64");

    const decrypted = await readDecryptedConnectorSecret(
      db,
      WS_ALPHA,
      TREG_SECRET_KEY,
      { env },
    );
    expect(decrypted?.plaintext).toBe(token1);
    expect(decrypted?.keyVersion).toBe(1);
    expect(decrypted?.fingerprintSha256).toBe(computeSecretFingerprint(token1));

    // Base64 KEK decodes identically
    const decryptedB64 = await readDecryptedConnectorSecret(
      db,
      WS_ALPHA,
      TREG_SECRET_KEY,
      { env: { BENCHMARK_VAULT_KEY: TEST_KEK_B64 } },
    );
    expect(decryptedB64?.plaintext).toBe(token1);

    // Workspace isolation: WS_BETA cannot read WS_ALPHA secret
    const betaRead = await readDecryptedConnectorSecret(
      db,
      WS_BETA,
      TREG_SECRET_KEY,
      { env },
    );
    expect(betaRead).toBeNull();
    const betaStatus = await getVaultStatus(db, WS_BETA, { env });
    expect(betaStatus.vaultReady).toBe(true);
    expect(betaStatus.secrets).toHaveLength(0);

    // Mark verified & inspect status metadata
    const marked = await markSecretVerified(db, WS_ALPHA, TREG_SECRET_KEY);
    expect(marked.updated).toBe(true);

    const alphaStatus = await getVaultStatus(db, WS_ALPHA, { env });
    expect(alphaStatus.vaultReady).toBe(true);
    expect(alphaStatus.keySource).toBe("env:PERCA_VAULT_KEY");
    expect(alphaStatus.secrets).toHaveLength(1);
    expect(alphaStatus.secrets[0]?.lastVerifiedAt).not.toBeNull();
    expect(JSON.stringify(alphaStatus)).not.toContain(token1);
    expect(JSON.stringify(alphaStatus)).not.toContain(TEST_KEK_HEX_1);

    // Upsert replaces token cleanly
    const token2 = "treg_live_rotated_secret_value_ABCD";
    const replaced = await saveConnectorSecret(
      db,
      WS_ALPHA,
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: token2 },
      { env },
    );
    expect(replaced.hintLast4).toBe("ABCD");
    expect(replaced.lastVerifiedAt).toBeNull();

    const afterReplace = await readDecryptedConnectorSecret(
      db,
      WS_ALPHA,
      TREG_SECRET_KEY,
      { env },
    );
    expect(afterReplace?.plaintext).toBe(token2);

    // Delete is scoped and idempotent
    expect(await removeConnectorSecret(db, WS_BETA, TREG_SECRET_KEY)).toEqual({
      removed: false,
    });
    expect(await removeConnectorSecret(db, WS_ALPHA, TREG_SECRET_KEY)).toEqual({
      removed: true,
    });
    expect(await removeConnectorSecret(db, WS_ALPHA, TREG_SECRET_KEY)).toEqual({
      removed: false,
    });
  });

  it("decrypts legacy key_version = 0 rows and rotates them cleanly to key_version = 1 (and supports KEK rotation)", async () => {
    const legacyToken = "treg_legacy_sqlite_migrated_token_4242";
    const kek1 = Buffer.from(TEST_KEK_HEX_1, "hex");
    const legacyAad = buildLegacyV0Aad(TREG_SECRET_KEY, TREG_PROVIDER);
    const legacyBlob = encryptSecret(legacyToken, kek1, legacyAad);

    await db.insert(connectorSecrets).values({
      id: crypto.randomUUID(),
      workspaceId: WS_ALPHA,
      secretKey: TREG_SECRET_KEY,
      provider: TREG_PROVIDER,
      keyVersion: VAULT_KEY_VERSION_LEGACY,
      wrappedDekB64: null,
      ciphertextB64: legacyBlob.ciphertextB64,
      ivB64: legacyBlob.ivB64,
      authTagB64: legacyBlob.authTagB64,
      fingerprintSha256: computeSecretFingerprint(legacyToken),
      hintLast4: computeHintLast4(legacyToken),
      lastVerifiedAt: null,
      updatedAt: new Date(),
    });

    // Legacy v0 row decrypts seamlessly
    const env1 = { PERCA_VAULT_KEY: TEST_KEK_HEX_1 };
    const readV0 = await readDecryptedConnectorSecret(
      db,
      WS_ALPHA,
      TREG_SECRET_KEY,
      { env: env1 },
    );
    expect(readV0?.plaintext).toBe(legacyToken);
    expect(readV0?.keyVersion).toBe(0);

    // Explicit single-secret rotation v0 -> v1
    const rot1 = await rotateConnectorSecretToV1(
      db,
      WS_ALPHA,
      TREG_SECRET_KEY,
      { env: env1 },
    );
    expect(rot1.rotated).toBe(true);
    expect(rot1.previousKeyVersion).toBe(0);
    expect(rot1.summary.keyVersion).toBe(1);

    // Verify IV & ciphertext changed on disk
    const [rowAfterRot] = await db
      .select()
      .from(connectorSecrets)
      .where(
        and(
          eq(connectorSecrets.workspaceId, WS_ALPHA),
          eq(connectorSecrets.secretKey, TREG_SECRET_KEY),
        ),
      );
    expect(rowAfterRot?.keyVersion).toBe(1);
    expect(rowAfterRot?.ivB64).not.toBe(legacyBlob.ivB64);
    expect(rowAfterRot?.ciphertextB64).not.toBe(legacyBlob.ciphertextB64);

    // Decrypts as v1
    const readV1 = await readDecryptedConnectorSecret(
      db,
      WS_ALPHA,
      TREG_SECRET_KEY,
      { env: env1 },
    );
    expect(readV1?.plaintext).toBe(legacyToken);
    expect(readV1?.keyVersion).toBe(1);

    // Idempotent second call skips already-v1 secret
    const rot2 = await rotateConnectorSecretToV1(
      db,
      WS_ALPHA,
      TREG_SECRET_KEY,
      { env: env1 },
    );
    expect(rot2.rotated).toBe(false);

    // Workspace-wide rotation upgrades another v0 row + skips v1 row
    const secondLegacyToken = "openai_legacy_v0_secret_8899";
    const secondBlob = encryptSecret(
      secondLegacyToken,
      kek1,
      buildLegacyV0Aad("openai_api_key", "openai"),
    );
    await db.insert(connectorSecrets).values({
      id: crypto.randomUUID(),
      workspaceId: WS_ALPHA,
      secretKey: "openai_api_key",
      provider: "openai",
      keyVersion: 0,
      wrappedDekB64: null,
      ciphertextB64: secondBlob.ciphertextB64,
      ivB64: secondBlob.ivB64,
      authTagB64: secondBlob.authTagB64,
      fingerprintSha256: computeSecretFingerprint(secondLegacyToken),
      hintLast4: computeHintLast4(secondLegacyToken),
      lastVerifiedAt: null,
      updatedAt: new Date(),
    });

    const bulk = await rotateWorkspaceSecretsToV1(db, WS_ALPHA, { env: env1 });
    expect(bulk.rotatedCount).toBe(1);
    expect(bulk.skippedCount).toBe(1);

    // KEK1 -> KEK2 rotation across entire workspace
    const env2 = { PERCA_VAULT_KEY: TEST_KEK_HEX_2 };
    const kekRotation = await rotateWorkspaceSecretsToV1(db, WS_ALPHA, {
      env: env1,
      targetKeyOptions: { env: env2 },
    });
    expect(kekRotation.rotatedCount).toBe(2);

    // Old KEK now fails closed; new KEK decrypts cleanly
    await expect(
      readDecryptedConnectorSecret(db, WS_ALPHA, TREG_SECRET_KEY, {
        env: env1,
      }),
    ).rejects.toMatchObject({ code: "DECRYPTION_FAILED" });

    const withNewKek = await readDecryptedConnectorSecret(
      db,
      WS_ALPHA,
      TREG_SECRET_KEY,
      { env: env2 },
    );
    expect(withNewKek?.plaintext).toBe(legacyToken);
  });

  it("rejects cross-workspace ciphertext transplant via workspace-bound v1 AAD without leaking secret data", async () => {
    const token = "treg_live_sensitive_aad_bound_secret_7777";
    const env = { PERCA_VAULT_KEY: TEST_KEK_HEX_1 };

    await saveConnectorSecret(
      db,
      WS_ALPHA,
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token },
      { env },
    );

    const [alphaRow] = await db
      .select()
      .from(connectorSecrets)
      .where(
        and(
          eq(connectorSecrets.workspaceId, WS_ALPHA),
          eq(connectorSecrets.secretKey, TREG_SECRET_KEY),
        ),
      );
    const row = must(alphaRow, "alphaRow");

    // Simulate attacker copying ciphertext row verbatim into WS_BETA
    await db.insert(connectorSecrets).values({
      id: crypto.randomUUID(),
      workspaceId: WS_BETA,
      secretKey: row.secretKey,
      provider: row.provider,
      keyVersion: 1,
      wrappedDekB64: null,
      ciphertextB64: row.ciphertextB64,
      ivB64: row.ivB64,
      authTagB64: row.authTagB64,
      fingerprintSha256: row.fingerprintSha256,
      hintLast4: row.hintLast4,
      lastVerifiedAt: null,
      updatedAt: new Date(),
    });

    let caughtErr: unknown;
    try {
      await readDecryptedConnectorSecret(db, WS_BETA, TREG_SECRET_KEY, { env });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(VaultError);
    expect((caughtErr as VaultError).code).toBe("DECRYPTION_FAILED");
    const errMsg = (caughtErr as Error).message;
    expect(errMsg).not.toContain(token);
    expect(errMsg).not.toContain(row.ciphertextB64);
    expect(errMsg).not.toContain(TEST_KEK_HEX_1);
  });

  it("fails closed on missing/invalid/insecure KEKs while keeping free Layer 1 operations usable", async () => {
    const emptyEnv = {};

    // Vault fails closed on write & read
    await expect(
      saveConnectorSecret(
        db,
        WS_ALPHA,
        {
          secretKey: TREG_SECRET_KEY,
          provider: TREG_PROVIDER,
          token: "treg_live_token_123456",
        },
        { env: emptyEnv },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof VaultUnavailableError &&
        err.code === "VAULT_KEY_MISSING",
    );

    const statusMissing = await getVaultStatus(db, WS_ALPHA, { env: emptyEnv });
    expect(statusMissing.vaultReady).toBe(false);
    expect(statusMissing.keyErrorCode).toBe("VAULT_KEY_MISSING");

    // Invalid KEK fails closed without leaking invalid value
    const badKey = "not-a-valid-32-byte-secret-value-xyz";
    let invalidErr: unknown;
    try {
      resolveVaultMasterKey({ env: { PERCA_VAULT_KEY: badKey } });
    } catch (err) {
      invalidErr = err;
    }
    expect(invalidErr).toBeInstanceOf(VaultUnavailableError);
    expect((invalidErr as VaultUnavailableError).code).toBe(
      "VAULT_KEY_INVALID",
    );
    expect((invalidErr as Error).message).not.toContain(badKey);

    // Free Layer 1 project operations work with zero vault key configured
    const proj = await createProject(db, WS_ALPHA, {
      name: "Layer 1 Free Benchmark",
      country: "FR",
      brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
    });
    const listed = await listProjects(db, WS_ALPHA);
    expect(listed.some((p) => p.id === proj.id)).toBe(true);

    // OWASP key separation checks for explicit external key file
    const dataDir = path.join(tmpRoot, "data-dir");
    const externalDir = path.join(tmpRoot, "external-keys");
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(externalDir, { recursive: true });

    const keyInsideData = path.join(dataDir, "vault.key");
    await fsp.writeFile(keyInsideData, TEST_KEK_HEX_1, { mode: 0o600 });
    expect(() =>
      resolveVaultMasterKey({
        env: { PERCA_VAULT_KEY_FILE: keyInsideData },
        dataDir,
      }),
    ).toThrow(VaultUnavailableError);
    try {
      resolveVaultMasterKey({
        env: { PERCA_VAULT_KEY_FILE: keyInsideData },
        dataDir,
      });
    } catch (err) {
      expect((err as VaultUnavailableError).code).toBe("VAULT_KEY_IN_DATA_DIR");
    }

    const permissiveKey = path.join(externalDir, "permissive.key");
    await fsp.writeFile(permissiveKey, TEST_KEK_HEX_1, { mode: 0o644 });
    await fsp.chmod(permissiveKey, 0o644);
    try {
      resolveVaultMasterKey({
        env: { PERCA_VAULT_KEY_FILE: permissiveKey },
        dataDir,
      });
      expect.unreachable("should reject permissive key file");
    } catch (err) {
      expect((err as VaultUnavailableError).code).toBe(
        "VAULT_KEY_INSECURE_PERMISSIONS",
      );
    }

    const validKeyFile = path.join(externalDir, "valid.key");
    await fsp.writeFile(validKeyFile, TEST_KEK_HEX_1, { mode: 0o600 });
    await fsp.chmod(validKeyFile, 0o600);

    const symlinkKey = path.join(externalDir, "symlink.key");
    await fsp.symlink(validKeyFile, symlinkKey);
    try {
      resolveVaultMasterKey({
        env: { PERCA_VAULT_KEY_FILE: symlinkKey },
        dataDir,
      });
      expect.unreachable("should reject symlinked key file");
    } catch (err) {
      expect((err as VaultUnavailableError).code).toBe("VAULT_KEY_SYMLINK");
    }

    const resolvedFile = resolveVaultMasterKey({
      env: { PERCA_VAULT_KEY_FILE: validKeyFile },
      dataDir,
    });
    expect(resolvedFile.source).toBe("file");
    expect(resolvedFile.key.toString("hex")).toBe(TEST_KEK_HEX_1);

    // P0.3: Symlinked parent directory is rejected even if leaf file is regular 0600
    const symlinkParentDir = path.join(tmpRoot, "symlink-parent-dir");
    await fsp.symlink(externalDir, symlinkParentDir);
    try {
      resolveVaultMasterKey({
        env: {
          PERCA_VAULT_KEY_FILE: path.join(symlinkParentDir, "valid.key"),
        },
        dataDir,
      });
      expect.unreachable("should reject symlinked parent directory");
    } catch (err) {
      expect((err as VaultUnavailableError).code).toBe("VAULT_KEY_SYMLINK");
    }

    // P0.3: Executable owner mode (0700) rejected
    const execKey = path.join(externalDir, "exec.key");
    await fsp.writeFile(execKey, TEST_KEK_HEX_1, { mode: 0o700 });
    await fsp.chmod(execKey, 0o700);
    try {
      resolveVaultMasterKey({
        env: { PERCA_VAULT_KEY_FILE: execKey },
        dataDir,
      });
      expect.unreachable("should reject 0700 key file");
    } catch (err) {
      expect((err as VaultUnavailableError).code).toBe(
        "VAULT_KEY_INSECURE_PERMISSIONS",
      );
    }

    // P0.3: Omitted dataDir & DATA_DIR still enforces default `./data` containment
    const defaultDataKeyPath = path.resolve("./data/.vault.key");
    try {
      resolveVaultMasterKey({
        env: { PERCA_VAULT_KEY_FILE: defaultDataKeyPath },
      });
      expect.unreachable(
        "should reject ./data/.vault.key when DATA_DIR omitted",
      );
    } catch (err) {
      expect((err as VaultUnavailableError).code).toBe("VAULT_KEY_IN_DATA_DIR");
    }

    // P1.9: Outbound sanitizer redacts PERCA_VAULT_KEY + plaintext/masterKey/ciphertext/iv/authTag keys
    const sanitized = sanitizeAgentOutput({
      msg: `PERCA_VAULT_KEY=${TEST_KEK_HEX_1}`,
      PERCA_VAULT_KEY: TEST_KEK_HEX_1,
      plaintext: "super-secret-plain",
      masterKey: TEST_KEK_HEX_1,
      master_key: TEST_KEK_HEX_2,
      ciphertext: "raw-cipher",
      ciphertextB64: "b64-cipher",
      ciphertext_b64: "b64-cipher-snake",
      ivB64: "iv-val",
      iv_b64: "iv-val-snake",
      authTagB64: "tag-val",
      auth_tag_b64: "tag-val-snake",
    });
    const sanitizedJson = JSON.stringify(sanitized);
    expect(sanitizedJson).not.toContain(TEST_KEK_HEX_1);
    expect(sanitizedJson).not.toContain(TEST_KEK_HEX_2);
    expect(sanitizedJson).not.toContain("super-secret-plain");
    expect(sanitizedJson).not.toContain("raw-cipher");
    expect(sanitizedJson).not.toContain("b64-cipher");
    expect(sanitizedJson).not.toContain("iv-val");
    expect(sanitizedJson).not.toContain("tag-val");
  });

  it("P0.2: prevents delimiter collisions in canonical tuple v1 AAD while preserving legacy v0 AAD", () => {
    const aadA = buildWorkspaceV1Aad("a:b", "c", "d");
    const aadB = buildWorkspaceV1Aad("a", "b:c", "d");
    expect(aadA).not.toBe(aadB);
    expect(aadA).toBe(JSON.stringify(["perca:v1", "a:b", "c", "d"]));
    expect(aadB).toBe(JSON.stringify(["perca:v1", "a", "b:c", "d"]));

    const kek = Buffer.from(TEST_KEK_HEX_1, "hex");
    const blob = encryptSecret("treg_collision_test_9999", kek, aadA);
    expect(decryptSecret(blob, kek, aadA)).toBe("treg_collision_test_9999");
    expect(() => decryptSecret(blob, kek, aadB)).toThrow(VaultError);

    // Legacy v0 AAD remains unchanged for SQLite migration compatibility
    expect(buildLegacyV0Aad("treg_api_token", "treg")).toBe(
      "marketing-benchmark:v0:treg_api_token:treg",
    );
  });

  it("P1.2 & P1.1: serializes concurrent KEK rotation vs upsertConnectorSecret under workspaces FOR UPDATE and resolves rotated KEK after lock acquisition", async () => {
    // Shared mutable env simulates live KEK swap completing during rotation:
    // the waiting writer starts while KEK1 is still active in `sharedEnv`,
    // blocks on `workspaces FOR UPDATE`, and MUST resolve KEK2 after acquiring the lock!
    const sharedEnv: Record<string, string | undefined> = {
      PERCA_VAULT_KEY: TEST_KEK_HEX_1,
    };
    const env1 = { PERCA_VAULT_KEY: TEST_KEK_HEX_1 };
    const env2 = { PERCA_VAULT_KEY: TEST_KEK_HEX_2 };

    await upsertConnectorSecret(
      db,
      WS_ALPHA,
      {
        secretKey: "existing_secret",
        provider: "treg",
        token: "treg_existing_before_rotation_1111",
      },
      { env: sharedEnv },
    );

    const poolRot = harness.createPool({
      max: 2,
      application_name: "m2b_vault_rotate",
    });
    const poolUpsert = harness.createPool({
      max: 2,
      application_name: "m2b_vault_upsert",
    });

    let signalLocked!: () => void;
    const lockedReady = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    let releaseRotate!: () => void;
    const allowRotateFinish = new Promise<void>((resolve) => {
      releaseRotate = resolve;
    });

    const rotPromise = rotateWorkspaceKek(createAppDb(poolRot), WS_ALPHA, {
      env: env1,
      targetKeyOptions: { env: env2 },
      afterLockHook: async () => {
        signalLocked();
        await allowRotateFinish;
        // Rotate active env KEK right before releasing the workspace lock
        sharedEnv.PERCA_VAULT_KEY = TEST_KEK_HEX_2;
      },
    });

    await lockedReady;

    // Concurrent upsert starts while `sharedEnv.PERCA_VAULT_KEY` is STILL KEK1!
    // Because lock is acquired BEFORE resolving KEK & encrypting, it waits for rotation
    // and encrypts with KEK2!
    const upsertPromise = upsertConnectorSecret(
      createAppDb(poolUpsert),
      WS_ALPHA,
      {
        secretKey: "concurrent_secret",
        provider: "treg",
        token: "treg_concurrent_after_rotation_2222",
      },
      { env: sharedEnv },
    );

    await waitForPgLockWait(harness.pool, "m2b_vault_upsert");
    releaseRotate();

    const [rotRes, upsertRes] = await Promise.all([rotPromise, upsertPromise]);
    expect(rotRes.rotatedCount).toBe(1);
    expect(upsertRes.secretKey).toBe("concurrent_secret");

    // Both rows decrypt cleanly under KEK2 and fail under KEK1 (zero mixed-KEK rows!)
    const readExisting = await readDecryptedConnectorSecret(
      db,
      WS_ALPHA,
      "existing_secret",
      { env: env2 },
    );
    const readConcurrent = await readDecryptedConnectorSecret(
      db,
      WS_ALPHA,
      "concurrent_secret",
      { env: env2 },
    );
    expect(readExisting?.plaintext).toBe("treg_existing_before_rotation_1111");
    expect(readConcurrent?.plaintext).toBe(
      "treg_concurrent_after_rotation_2222",
    );
    await expect(
      readDecryptedConnectorSecret(db, WS_ALPHA, "concurrent_secret", {
        env: env1,
      }),
    ).rejects.toMatchObject({ code: "DECRYPTION_FAILED" });
  });
});
