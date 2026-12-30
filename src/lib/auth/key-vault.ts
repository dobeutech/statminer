import crypto from 'node:crypto';

/**
 * Environment variable name for the 32-byte master encryption key
 * (64-char hex or 32-byte base64). Never hardcode or log this value.
 */
export const KEY_ENCRYPTION_ENV_VAR = 'STATMINER_KEY_ENCRYPTION_KEY';

const CIPHER_ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const AUTH_TAG_BYTES = 16;

export interface EncryptedProviderKeyRecord {
  accountId: string;
  providerId: string;
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyVersion: string;
  /** Non-reversible identifier for UI display; never contains plaintext secret material. */
  fingerprint: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicProviderKeyMetadata {
  providerId: string;
  keyVersion: string;
  fingerprint: string;
  createdAt: string;
  updatedAt: string;
}

export interface AccountKeyStore {
  setKey(input: { accountId: string; providerId: string; plaintextKey: string }): Promise<PublicProviderKeyMetadata>;
  getDecryptedKey(input: { accountId: string; providerId: string }): Promise<string | null>;
  listKeyMetadata(accountId: string): Promise<PublicProviderKeyMetadata[]>;
  deleteKey(input: { accountId: string; providerId: string }): Promise<boolean>;
}

/**
 * Parse a 32-byte master encryption key from hex (64 chars) or base64.
 * Fails closed if missing or wrong length.
 */
export function parseMasterEncryptionKey(raw: string | undefined): Buffer {
  if (!raw || raw.trim() === '') {
    throw new Error(`${KEY_ENCRYPTION_ENV_VAR} is not configured`);
  }

  const trimmed = raw.trim();
  let key: Buffer;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    key = Buffer.from(trimmed, 'hex');
  } else if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length % 4 === 0) {
    key = Buffer.from(trimmed, 'base64');
  } else {
    throw new Error(`${KEY_ENCRYPTION_ENV_VAR} must be a 64-char hex or valid base64 32-byte key`);
  }

  if (key.length !== KEY_BYTES) {
    throw new Error(`${KEY_ENCRYPTION_ENV_VAR} must decode to exactly ${KEY_BYTES} bytes`);
  }

  return key;
}

function buildAad(accountId: string, providerId: string, keyVersion: string): Buffer {
  return Buffer.from(`${accountId}\u0000${providerId}\u0000${keyVersion}`, 'utf8');
}

function computeFingerprint(plaintext: string): string {
  const digest = crypto.createHash('sha256').update(plaintext, 'utf8').digest('hex');
  return `sha256:${digest.slice(0, 12)}`;
}

/**
 * Encrypt a user provider key with AES-256-GCM and AAD bound to accountId + providerId.
 * A ciphertext copied to another account or provider fails authentication on decrypt.
 */
export function encryptProviderKey(
  masterKey: Buffer,
  input: {
    accountId: string;
    providerId: string;
    plaintextKey: string;
    keyVersion?: string;
    nowIso?: string;
  }
): EncryptedProviderKeyRecord {
  if (masterKey.length !== KEY_BYTES) {
    throw new RangeError(`Master key must be ${KEY_BYTES} bytes`);
  }
  const accountId = input.accountId.trim();
  const providerId = input.providerId.trim().toLowerCase();
  const plaintextKey = input.plaintextKey.trim();
  if (!accountId || !providerId || !plaintextKey) {
    throw new Error('accountId, providerId, and plaintextKey must be non-blank');
  }

  const keyVersion = input.keyVersion ?? 'v1';
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(CIPHER_ALGORITHM, masterKey, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  cipher.setAAD(buildAad(accountId, providerId, keyVersion));

  const ciphertext = Buffer.concat([cipher.update(plaintextKey, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const timestamp = input.nowIso ?? new Date().toISOString();

  return {
    accountId,
    providerId,
    ciphertext,
    iv,
    authTag,
    keyVersion,
    fingerprint: computeFingerprint(plaintextKey),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/**
 * Decrypt an encrypted provider key, enforcing accountId + providerId AAD binding.
 */
export function decryptProviderKey(
  masterKey: Buffer,
  input: {
    accountId: string;
    providerId: string;
    record: EncryptedProviderKeyRecord;
  }
): string {
  if (masterKey.length !== KEY_BYTES) {
    throw new RangeError(`Master key must be ${KEY_BYTES} bytes`);
  }

  const accountId = input.accountId.trim();
  const providerId = input.providerId.trim().toLowerCase();
  if (input.record.accountId !== accountId || input.record.providerId !== providerId) {
    throw new Error('Key record scope mismatch');
  }

  const decipher = crypto.createDecipheriv(CIPHER_ALGORITHM, masterKey, input.record.iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAAD(buildAad(accountId, providerId, input.record.keyVersion));
  decipher.setAuthTag(input.record.authTag);

  const plaintext = Buffer.concat([
    decipher.update(input.record.ciphertext),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}

export function toPublicKeyMetadata(record: EncryptedProviderKeyRecord): PublicProviderKeyMetadata {
  return {
    providerId: record.providerId,
    keyVersion: record.keyVersion,
    fingerprint: record.fingerprint,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * In-memory encrypted key store implementing the account_provider_keys contract
 * for local tests and doubles. Stores only AES-256-GCM ciphertext, never plaintext.
 */
export class InMemoryAccountKeyStore implements AccountKeyStore {
  private readonly masterKey: Buffer;
  private readonly records = new Map<string, EncryptedProviderKeyRecord>();

  constructor(masterKey: Buffer) {
    if (masterKey.length !== KEY_BYTES) {
      throw new RangeError(`Master key must be ${KEY_BYTES} bytes`);
    }
    this.masterKey = Buffer.from(masterKey);
  }

  async setKey(input: {
    accountId: string;
    providerId: string;
    plaintextKey: string;
  }): Promise<PublicProviderKeyMetadata> {
    const providerId = input.providerId.trim().toLowerCase();
    const compositeKey = this.compositeKey(input.accountId, providerId);
    const existing = this.records.get(compositeKey);
    const encrypted = encryptProviderKey(this.masterKey, {
      accountId: input.accountId,
      providerId,
      plaintextKey: input.plaintextKey,
    });

    if (existing) {
      encrypted.createdAt = existing.createdAt;
    }

    this.records.set(compositeKey, encrypted);
    return toPublicKeyMetadata(encrypted);
  }

  async getDecryptedKey(input: {
    accountId: string;
    providerId: string;
  }): Promise<string | null> {
    const providerId = input.providerId.trim().toLowerCase();
    const record = this.records.get(this.compositeKey(input.accountId, providerId));
    if (!record) {
      return null;
    }
    return decryptProviderKey(this.masterKey, {
      accountId: input.accountId,
      providerId,
      record,
    });
  }

  async listKeyMetadata(accountId: string): Promise<PublicProviderKeyMetadata[]> {
    const normalizedAccountId = accountId.trim();
    const result: PublicProviderKeyMetadata[] = [];
    for (const record of this.records.values()) {
      if (record.accountId === normalizedAccountId) {
        result.push(toPublicKeyMetadata(record));
      }
    }
    return result.sort((a, b) => a.providerId.localeCompare(b.providerId));
  }

  async deleteKey(input: { accountId: string; providerId: string }): Promise<boolean> {
    const providerId = input.providerId.trim().toLowerCase();
    return this.records.delete(this.compositeKey(input.accountId, providerId));
  }

  /** Test inspection helper returning a copy of the stored encrypted record (no plaintext). */
  getRawRecordForInspection(accountId: string, providerId: string): EncryptedProviderKeyRecord | null {
    const record = this.records.get(this.compositeKey(accountId, providerId.trim().toLowerCase()));
    if (!record) return null;
    return {
      ...record,
      ciphertext: Buffer.from(record.ciphertext),
      iv: Buffer.from(record.iv),
      authTag: Buffer.from(record.authTag),
    };
  }

  private compositeKey(accountId: string, providerId: string): string {
    return `${accountId.trim()}\u0000${providerId}`;
  }
}
