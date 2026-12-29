/**
 * Unit tests for the data source connectors added in PR #10
 * (Census, FRED, World Bank) plus the shared types/validation helpers
 * and the registry in index.ts. All network access is mocked.
 */
import {
  CensusDataSource,
  censusSource,
  ACS_VARIABLES,
} from '@/lib/data/sources/census';
import { FredDataSource, FRED_SERIES } from '@/lib/data/sources/fred';
import {
  WorldBankDataSource,
  worldBankSource,
  WORLDBANK_INDICATORS,
  MAJOR_COUNTRIES,
  REGIONS,
} from '@/lib/data/sources/worldbank';
import {
  validateDataResult,
  DataResultSchema,
  FetchParamsSchema,
} from '@/lib/data/sources/types';
import {
  DATA_SOURCES,
  getDataSource,
  searchAllSources,
  getAllDatasets,
} from '@/lib/data/sources';

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('validateDataResult', () => {
  const base = {
    source: 'census',
    dataset: 'acs/acs1',
    data: [{ NAME: 'Alabama', B01001_001E: 100 }],
    metadata: {
      fetchedAt: new Date(),
      rowCount: 1,
      columns: ['NAME', 'B01001_001E'],
    },
  };

  it('accepts a fresh, non-empty result with no warnings', () => {
    const r = validateDataResult(base);
    expect(r.valid).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.data.source).toBe('census');
  });

  it('warns on stale data and on empty data', () => {
    const stale = {
      ...base,
      data: [],
      metadata: {
        ...base.metadata,
        fetchedAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000),
        rowCount: 0,
      },
    };
    const r = validateDataResult(stale);
    expect(r.valid).toBe(true);
    expect(r.warnings.some((w) => w.includes('45 days old'))).toBe(true);
    expect(r.warnings).toContain('Query returned no results');
  });

  it('rejects malformed input with per-path errors', () => {
    const r = validateDataResult({ source: 42 });
    expect(r.valid).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.errors[0]).toHaveProperty('path');
    expect(r.errors[0]).toHaveProperty('message');
  });

  it('FetchParamsSchema enforces positive limit and non-negative offset', () => {
    expect(FetchParamsSchema.safeParse({ limit: 10, offset: 0 }).success).toBe(true);
    expect(FetchParamsSchema.safeParse({ limit: -1 }).success).toBe(false);
    expect(FetchParamsSchema.safeParse({ offset: -2 }).success).toBe(false);
    expect(DataResultSchema.safeParse(base).success).toBe(true);
  });
});

describe('CensusDataSource', () => {
  it('exposes static metadata and the dataset catalog without a network call', async () => {
    const ds = new CensusDataSource();
    expect(ds.requiresApiKey).toBe(false);
    const datasets = await ds.getDatasets();
    expect(datasets.map((d) => d.id)).toContain('acs/acs1');
    expect(Object.keys(ACS_VARIABLES)).toContain('B01001_001E');
    expect(censusSource).toBeInstanceOf(CensusDataSource);
  });

  it('search matches datasets and ACS variable names, case-insensitively', async () => {
    const ds = new CensusDataSource();
    const byDataset = await ds.search('American Community');
    expect(byDataset.some((d) => d.id === 'acs/acs1')).toBe(true);
    const byVariable = await ds.search('median household income');
    expect(byVariable.some((d) => d.id === 'acs/acs5:B19013_001E')).toBe(true);
    expect(await ds.search('zzz-no-match')).toEqual([]);
  });

  it('rate limits depend on whether an API key is configured', () => {
    expect(new CensusDataSource().getRateLimits().requestsPerMinute).toBe(20);
    expect(new CensusDataSource('k').getRateLimits().requestsPerMinute).toBe(120);
  });

  it('fetch transforms the array-of-arrays payload and masks the API key', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse([
        ['NAME', 'B01001_001E', 'state'],
        ['Alabama', '5024279', '01'],
        ['Alaska', '733391', '02'],
      ])
    );
    const ds = new CensusDataSource('SECRETKEY');
    const r = await ds.fetch('acs/acs1', { year: 2021 });
    expect(r.data).toHaveLength(2);
    expect(r.data[0]).toEqual({ NAME: 'Alabama', B01001_001E: 5024279, state: 1 });
    expect(r.metadata.columns).toEqual(['NAME', 'B01001_001E', 'state']);
    expect(r.metadata.sourceUrl).not.toContain('SECRETKEY');
    expect(r.metadata.sourceUrl).toContain('[API_KEY]');
    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('/2021/acs/acs1');
    expect(calledUrl).toContain('key=SECRETKEY');
  });

  it('fetch throws a wrapped error on a non-OK response', async () => {
    mockFetch.mockResolvedValue(jsonResponse('bad request', false, 400));
    const ds = new CensusDataSource();
    await expect(ds.fetch('acs/acs1', {})).rejects.toThrow('Failed to fetch Census data');
  });

  it('convenience methods delegate to fetch with the right geography', async () => {
    mockFetch.mockResolvedValue(jsonResponse([['NAME'], ['X']]));
    const ds = new CensusDataSource();
    await ds.getStatePopulations(2020);
    expect(mockFetch.mock.calls[0][0]).toContain('for=state%3A*');
    mockFetch.mockClear();
    await ds.getCountyData('06', ['B01001_001E']);
    expect(mockFetch.mock.calls[0][0]).toContain('/acs/acs5?');
    mockFetch.mockClear();
    await ds.getStateIncomes();
    await ds.getStateDemographics('06');
    expect(mockFetch.mock.calls.length).toBe(2);
  });
});

describe('FredDataSource', () => {
  it('getDatasets returns the popular series catalog', async () => {
    const ds = new FredDataSource('key');
    const datasets = await ds.getDatasets();
    expect(datasets.map((d) => d.id)).toContain('GDP');
    expect(FRED_SERIES['UNRATE'].name).toBe('Unemployment Rate');
    expect(ds.getRateLimits().requestsPerDay).toBe(10000);
  });

  it('search maps API results', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        seriess: [
          { id: 'GDP', title: 'Gross Domestic Product', notes: 'n', last_updated: '2024-01-01 00:00:00' },
        ],
      })
    );
    const ds = new FredDataSource('key');
    const results = await ds.search('gdp');
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('Gross Domestic Product');
    expect(results[0].lastUpdated).toBeInstanceOf(Date);
  });

  it('search falls back to the local catalog when the API fails', async () => {
    mockFetch.mockResolvedValue(jsonResponse({}, false, 500));
    const ds = new FredDataSource('key');
    const results = await ds.search('unemployment');
    expect(results.map((d) => d.id)).toContain('UNRATE');
  });

  it('fetch transforms observations, mapping "." to null', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        frequency_short: 'M',
        observations: [
          { date: '2023-01-01', value: '3.4' },
          { date: '2023-02-01', value: '.' },
        ],
      })
    );
    const ds = new FredDataSource('key');
    const r = await ds.fetch('UNRATE', { year: 2023, limit: 10, offset: 5 });
    expect(r.data[0]).toEqual({ date: '2023-01-01', value: 3.4, seriesId: 'UNRATE' });
    expect(r.data[1].value).toBeNull();
    expect(r.metadata.freshness).toBe('monthly');
    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toContain('observation_start=2023-01-01');
    expect(calledUrl).toContain('limit=10');
    expect(calledUrl).toContain('offset=5');
  });

  it('fetch surfaces the API error message', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error_message: 'Bad key' }, false, 400));
    const ds = new FredDataSource('bad');
    await expect(ds.fetch('GDP', {})).rejects.toThrow('Bad key');
  });

  it('convenience methods and multi-series fetch keep fulfilled results only', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({ frequency_short: 'A', observations: [{ date: '2023-01-01', value: '1' }] })
    );
    const ds = new FredDataSource('key');
    const gdp = await ds.getGDP(2023);
    expect(gdp.metadata.freshness).toBe('annual');
    await ds.getUnemploymentRate();
    await ds.getInflation();
    await ds.getFedFundsRate();
    const multi = await ds.getMultipleSeries(['GDP', 'UNRATE']);
    expect(multi).toHaveLength(2);
  });
});

describe('WorldBankDataSource', () => {
  it('getDatasets returns the indicator catalog and exports are populated', async () => {
    const ds = new WorldBankDataSource();
    const datasets = await ds.getDatasets();
    expect(datasets.map((d) => d.id)).toContain('NY.GDP.MKTP.CD');
    expect(WORLDBANK_INDICATORS['SP.POP.TOTL'].name).toBe('Population, total');
    expect(MAJOR_COUNTRIES['USA']).toBe('United States');
    expect(REGIONS['WLD']).toBe('World');
    expect(worldBankSource).toBeInstanceOf(WorldBankDataSource);
    expect(ds.getRateLimits().requestsPerDay).toBe(50000);
  });

  it('search uses the API when it responds OK', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse([{}, [{ id: 'NY.GDP.MKTP.CD', name: 'GDP', sourceNote: 'note' }]])
    );
    const ds = new WorldBankDataSource();
    const results = await ds.search('gdp');
    expect(results).toHaveLength(1);
    expect(results[0].description).toBe('note');
  });

  it('search falls back to the local catalog when the API fails', async () => {
    mockFetch.mockRejectedValue(new Error('network down'));
    const ds = new WorldBankDataSource();
    const results = await ds.search('population');
    expect(results.map((d) => d.id)).toContain('SP.POP.TOTL');
  });

  it('fetch transforms rows and drops null values', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse([
        { total: 2 },
        [
          {
            country: { value: 'United States', id: 'US' },
            countryiso3code: 'USA',
            date: '2022',
            value: 3.3e13,
            indicator: { id: 'NY.GDP.MKTP.CD', value: 'GDP (current US$)' },
          },
          {
            country: { value: 'Canada', id: 'CA' },
            countryiso3code: 'CAN',
            date: '2022',
            value: null,
            indicator: { id: 'NY.GDP.MKTP.CD', value: 'GDP (current US$)' },
          },
        ],
      ])
    );
    const ds = new WorldBankDataSource();
    const r = await ds.fetch('NY.GDP.MKTP.CD', { year: 2022 });
    expect(r.data).toHaveLength(1);
    expect(r.data[0]).toMatchObject({ country: 'United States', countryCode: 'USA', year: 2022 });
    expect(r.metadata.rowCount).toBe(1);
  });

  it('fetch returns an empty result when the API has no rows', async () => {
    mockFetch.mockResolvedValue(jsonResponse([{ total: 0 }, null]));
    const ds = new WorldBankDataSource();
    const r = await ds.fetch('NY.GDP.MKTP.CD', {});
    expect(r.data).toEqual([]);
    expect(r.metadata.rowCount).toBe(0);
  });

  it('fetch throws a wrapped error on a non-OK response', async () => {
    mockFetch.mockResolvedValue(jsonResponse({}, false, 503));
    const ds = new WorldBankDataSource();
    await expect(ds.fetch('X', {})).rejects.toThrow('Failed to fetch World Bank data');
  });

  it('convenience methods delegate to fetch', async () => {
    mockFetch.mockResolvedValue(jsonResponse([{ total: 0 }, null]));
    const ds = new WorldBankDataSource();
    await ds.getGlobalGDP(2020);
    expect(mockFetch.mock.calls[0][0]).toContain('NY.GDP.MKTP.CD');
    await ds.getCountryData('USA', 'SP.POP.TOTL');
    await ds.getPopulation('USA');
    await ds.getMajorEconomies('NY.GDP.MKTP.CD');
    await ds.getRegionalData('NY.GDP.MKTP.CD');
    const profile = await ds.getCountryProfile('USA');
    expect(profile).toHaveLength(6);
  });
});

describe('data source registry (index)', () => {
  it('registers census, fred, and worldbank with the right key requirements', () => {
    expect(DATA_SOURCES.map((s) => s.id)).toEqual(['census', 'fred', 'worldbank']);
    expect(getDataSource('census')).toBeInstanceOf(CensusDataSource);
    expect(getDataSource('fred', { fred: 'k' })).toBeInstanceOf(FredDataSource);
    expect(getDataSource('worldbank')).toBeInstanceOf(WorldBankDataSource);
    expect(getDataSource('nope')).toBeNull();
  });

  it('getAllDatasets aggregates every source', async () => {
    const all = await getAllDatasets();
    expect(all.length).toBeGreaterThan(20);
    expect(all.some((d) => d.source === 'census')).toBe(true);
    expect(all.some((d) => d.source === 'worldbank')).toBe(true);
  });

  it('searchAllSources merges fulfilled searches and survives failures', async () => {
    // FRED search succeeds via API; Census/WorldBank search locally or via API.
    mockFetch.mockResolvedValue(jsonResponse({ seriess: [] }));
    const results = await searchAllSources('population');
    expect(results.some((d) => d.source === 'census')).toBe(true);
  });
});
