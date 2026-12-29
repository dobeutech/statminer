import { z } from 'zod';

// Data contract for one observed value. Nothing here fetches anything.

/** Descriptive text. It is kept as supplied and may not carry a URL. */
const text = z
  .string()
  .refine((value) => value.trim() !== '', 'Must not be blank')
  .refine((value) => !value.includes('://'), 'Must not contain a URL');

/** An identifier StatMiner resolves server-side. It cannot spell a URL or path. */
const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'Must be an opaque identifier');

const CREDENTIAL_PARAM =
  /^(x-(amz|goog)-.+|(api|app|access|secret|(ocp-apim-)?subscription)?[-_]?key|(access|auth|refresh|id|session|private)?[-_]?token|(?:client)?[-_]?secret|password|pwd|auth|authorization|sig|signature|registrationkey|userid)$/i;

const PRIVATE_HOST_SUFFIX = /\.(localhost|local|internal|lan|home\.arpa)$/;

function isPublicSourceUrl(value: string): boolean {
  if (!/^https:\/\/[^\s\\]+$/i.test(value)) return false;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  const host = url.hostname.replace(/\.$/, '');
  const fragment = url.hash.slice(1);
  const paramNames = [
    ...url.searchParams.keys(),
    ...new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1)).keys(),
  ];

  return (
    url.username === '' &&
    url.password === '' &&
    host.includes('.') &&
    !host.startsWith('[') &&
    !/^[\d.]+$/.test(host) &&
    !PRIVATE_HOST_SUFFIX.test(host) &&
    !paramNames.some((name) => CREDENTIAL_PARAM.test(name))
  );
}

/**
 * Lexical check on a link that will be stored and shown to users. It rejects
 * obvious private hosts and credentials. It does not resolve DNS or follow
 * redirects, so a passing URL is NOT proven safe to fetch.
 */
export const PublicSourceUrlSchema = z
  .string()
  .refine(isPublicSourceUrl, 'Must be a public https link without credentials');

/** Where a row sat in an uploaded file. */
const RowLocationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('row'),
    rowNumber: z.int().positive(),
    /** Worksheet or table name. */
    container: text.optional(),
  }),
  z.strictObject({
    kind: z.literal('record'),
    /** Keys and indexes, e.g. ['items', 3]. Segments, so no path or URL string. */
    path: z.array(z.union([text, z.int().nonnegative()])).min(1),
  }),
]);

export const UploadRowSchema = z.strictObject({
  uploadId: opaqueId,
  location: RowLocationSchema,
});

export const ObservationSourceSchema = z.discriminatedUnion('visibility', [
  z.strictObject({
    visibility: z.literal('public'),
    name: text,
    /** Original source reference. */
    url: PublicSourceUrlSchema,
  }),
  z.strictObject({
    visibility: z.literal('private'),
    name: text,
    /** Original source reference, never a network or storage address. */
    referenceId: opaqueId,
    /** Present when the value came from an uploaded file. */
    uploadRow: UploadRowSchema.optional(),
  }),
]);

/** Inclusive calendar dates, so years, quarters, months and days share a shape. */
export const ObservationPeriodSchema = z
  .strictObject({ start: z.iso.date(), end: z.iso.date() })
  .refine(({ start, end }) => start <= end, 'Period start must not be after its end');

export const ObservationSchema = z.strictObject({
  value: z.number(), // Zod rejects NaN and Infinity
  unit: text,
  place: text,
  period: ObservationPeriodSchema,
  seriesId: text,
  source: ObservationSourceSchema,
  /** ISO 8601 in UTC (`Z` suffix). */
  retrievedAt: z.iso.datetime(),
});
