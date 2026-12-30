-- Durable account state, single-use email-bound invitations, and encrypted
-- account-scoped provider keys (section 5).

CREATE TABLE statminer.accounts (
  id TEXT PRIMARY KEY CHECK (btrim(id) <> ''),
  email TEXT NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND email <> ''),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  session_version INTEGER NOT NULL DEFAULT 1 CHECK (session_version >= 1),
  email_verified_at TIMESTAMPTZ NOT NULL,
  suspended_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (status = 'suspended' AND suspended_at IS NOT NULL) OR
    (status <> 'suspended')
  )
);

CREATE TABLE statminer.invitations (
  id TEXT PRIMARY KEY CHECK (btrim(id) <> ''),
  email TEXT NOT NULL CHECK (email = lower(btrim(email)) AND email <> ''),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  invited_by TEXT NULL REFERENCES statminer.accounts(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'redeemed', 'revoked', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_at TIMESTAMPTZ NULL,
  redeemed_by TEXT NULL REFERENCES statminer.accounts(id),
  revoked_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  CHECK (
    (status = 'redeemed' AND redeemed_at IS NOT NULL AND redeemed_by IS NOT NULL) OR
    (status <> 'redeemed' AND redeemed_at IS NULL AND redeemed_by IS NULL)
  ),
  CHECK (
    (status = 'revoked' AND revoked_at IS NOT NULL) OR
    (status <> 'revoked' AND revoked_at IS NULL)
  )
);

CREATE INDEX invitations_email_status_idx
  ON statminer.invitations (email, status);

CREATE TABLE statminer.account_provider_keys (
  id TEXT PRIMARY KEY CHECK (btrim(id) <> ''),
  account_id TEXT NOT NULL REFERENCES statminer.accounts(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL CHECK (btrim(provider_id) <> ''),
  ciphertext BYTEA NOT NULL CHECK (octet_length(ciphertext) > 0),
  iv BYTEA NOT NULL CHECK (octet_length(iv) = 12),
  auth_tag BYTEA NOT NULL CHECK (octet_length(auth_tag) = 16),
  key_version TEXT NOT NULL DEFAULT 'v1' CHECK (btrim(key_version) <> ''),
  key_fingerprint TEXT NOT NULL CHECK (btrim(key_fingerprint) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, provider_id)
);

COMMENT ON TABLE statminer.accounts IS 'Authoritative beta accounts and immediate suspension/session state';
COMMENT ON TABLE statminer.invitations IS 'Single-use email-bound beta invitations stored by SHA-256 token hash';
COMMENT ON TABLE statminer.account_provider_keys IS 'AES-256-GCM encrypted provider keys scoped per account and provider';
