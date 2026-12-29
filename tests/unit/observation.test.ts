import { ObservationSchema, PublicSourceUrlSchema } from '@/lib/data/observation';
import type { Observation } from '@/types/observation';

const publicObservation: Observation = {
  value: 12.5,
  unit: 'percent',
  place: 'United States',
  period: { start: '2025-01-01', end: '2025-12-31' },
  seriesId: 'SP.POP.TOTL',
  source: {
    visibility: 'public',
    name: 'World Bank',
    url: 'https://data.worldbank.org/indicator/SP.POP.TOTL?locations=US',
  },
  retrievedAt: '2026-01-15T10:30:00Z',
};

const privateObservation: Observation = {
  ...publicObservation,
  source: {
    visibility: 'private',
    name: 'Sales upload',
    referenceId: 'dataset_01',
    uploadRow: {
      uploadId: 'upload_01',
      location: { kind: 'row', rowNumber: 2, container: 'Q1 sales' },
    },
  },
};

const accepts = (input: unknown) => ObservationSchema.safeParse(input).success;

const withUploadRow = (uploadRow: unknown) => ({
  ...privateObservation,
  source: { ...privateObservation.source, uploadRow },
});

describe('ObservationSchema', () => {
  it.each([0, -42.5, 1e12])('keeps the finite value %p', (value) => {
    expect(ObservationSchema.parse({ ...publicObservation, value }).value).toBe(value);
  });

  it.each([NaN, Infinity, -Infinity, '1', null])('rejects the value %p', (value) => {
    expect(accepts({ ...publicObservation, value })).toBe(false);
  });

  it.each(Object.keys(publicObservation))('requires %s', (field) => {
    expect(accepts({ ...publicObservation, [field]: undefined })).toBe(false);
  });

  it.each(['unit', 'place', 'seriesId'])('rejects a blank or URL-bearing %s', (field) => {
    expect(accepts({ ...publicObservation, [field]: '  ' })).toBe(false);
    expect(accepts({ ...publicObservation, [field]: 's3://bucket/file' })).toBe(false);
  });

  it('accepts a single-day period', () => {
    const period = { start: '2024-02-29', end: '2024-02-29' };
    expect(accepts({ ...publicObservation, period })).toBe(true);
  });

  it.each([
    { start: '2025-02-29', end: '2025-03-01' },
    { start: '2025-12-31', end: '2025-01-01' },
    { start: '2025', end: '2025' },
  ])('rejects the period %p', (period) => {
    expect(accepts({ ...publicObservation, period })).toBe(false);
  });

  it.each(['2026-01-15', '2026-01-15T10:30:00', '2026-01-15T10:30:00+02:00'])(
    'rejects the non-UTC retrieval time %s',
    (retrievedAt) => {
      expect(accepts({ ...publicObservation, retrievedAt })).toBe(false);
    }
  );

  it('rejects unknown observation and source fields', () => {
    expect(accepts({ ...publicObservation, raw: {} })).toBe(false);
    expect(
      accepts({ ...publicObservation, source: { ...publicObservation.source, apiKey: 'x' } })
    ).toBe(false);
    expect(
      accepts({ ...privateObservation, source: { ...privateObservation.source, url: 'x' } })
    ).toBe(false);
  });

  it('keeps public and private branches apart', () => {
    expect(
      accepts({ ...publicObservation, source: { ...publicObservation.source, referenceId: 'a' } })
    ).toBe(false);
    expect(
      accepts({ ...publicObservation, source: { visibility: 'private', name: 'No reference' } })
    ).toBe(false);
  });

  it('allows a private source without an upload row', () => {
    const source = { visibility: 'private', name: 'Custom API', referenceId: 'source_01' };
    expect(accepts({ ...publicObservation, source })).toBe(true);
  });

  it.each([
    'https://storage.example.com/file.csv',
    'postgres://user:pass@db/statminer',
    '/var/uploads/file.csv',
  ])('rejects the private locator %s as a reference', (referenceId) => {
    expect(
      accepts({ ...privateObservation, source: { ...privateObservation.source, referenceId } })
    ).toBe(false);
  });

  it('accepts a record path location', () => {
    const uploadRow = { uploadId: 'u1', location: { kind: 'record', path: ['Price (USD/bbl)', 0] } };
    expect(accepts(withUploadRow(uploadRow))).toBe(true);
  });

  it.each([
    { uploadId: 'u1' },
    { location: { kind: 'row', rowNumber: 1 } },
    { uploadId: 'u1', location: { kind: 'row', rowNumber: 0 } },
    { uploadId: 'u1', location: { kind: 'record', path: [] } },
    { uploadId: 'u1', location: { kind: 'record', path: ['https://host/file'] } },
    { uploadId: 'u1', location: { kind: 'row', rowNumber: 1, container: 'gs://bucket' } },
  ])('rejects the upload row %p', (uploadRow) => {
    expect(accepts(withUploadRow(uploadRow))).toBe(false);
  });

  it.each([publicObservation, privateObservation])('survives a JSON round trip', (observation) => {
    const parsed = ObservationSchema.parse(JSON.parse(JSON.stringify(observation)));
    expect(parsed).toStrictEqual(observation);
  });
});

describe('PublicSourceUrlSchema', () => {
  it.each([
    'https://fred.stlouisfed.org/series/GDP',
    'https://api.census.gov/data/2023/acs/acs5?get=NAME&for=state:*',
    'https://example.org/table#section-2',
  ])('accepts %s', (url) => {
    expect(PublicSourceUrlSchema.safeParse(url).success).toBe(true);
  });

  it.each([
    'http://example.org/data',
    'ftp://example.org/data',
    'https:example.org',
    'https://[not-a-host',
    ' https://example.org',
    'https://user:pass@example.org/data',
    'https://user@example.org/data',
    'https://localhost/data',
    'https://intranet/data',
    'https://db.internal./data',
    'https://printer.local/data',
    'https://10.0.0.5/data',
    'https://0x7f.1/data',
    'https://[::1]/data',
    'https://api.stlouisfed.org/fred?api_key=abc',
    'https://api.census.gov/data?key=abc',
    'https://example.org/data?access_key=abc',
    'https://example.org/data?Ocp-Apim-Subscription-Key=abc',
    'https://example.org/data?access_token=abc',
    'https://example.org/data?id_token=abc',
    'https://bucket.s3.amazonaws.com/f?X-Amz-Signature=abc',
    'https://example.org/data#access_token=abc',
    'https://example.org/#/view?token=abc',
  ])('rejects %s', (url) => {
    expect(PublicSourceUrlSchema.safeParse(url).success).toBe(false);
  });
});
