import { tenantStorage } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import {
  AGENT_SORT_CURSOR_ERROR_CODE,
  AGENT_SORT_OPTIONS,
  mapMarketplaceListError,
  marketplaceMineFilter,
  refreshMarketplaceTrending,
  resolveMarketplaceListQuery,
} from './marketplace';

describe('resolveMarketplaceListQuery', () => {
  test('keeps every offered sort mode', () => {
    for (const sort of AGENT_SORT_OPTIONS) {
      expect(resolveMarketplaceListQuery({ sort }).sort).toBe(sort);
    }
  });

  test('leaves the mode unset so the endpoint keeps its own order', () => {
    for (const sort of ['', 'relevance', 'AUTHOR', '$where', undefined]) {
      expect(resolveMarketplaceListQuery({ sort } as { sort?: string }).sort).toBeUndefined();
    }
  });

  test('ignores a repeated sort parameter rather than passing an array on', () => {
    expect(resolveMarketplaceListQuery({ sort: ['popular', 'author'] }).sort).toBeUndefined();
  });

  test('restricts to the caller only for mine=1', () => {
    expect(resolveMarketplaceListQuery({ mine: '1' }).mineOnly).toBe(true);
    for (const mine of ['0', 'true', '', ['1'], undefined]) {
      expect(resolveMarketplaceListQuery({ mine } as { mine?: string }).mineOnly).toBe(false);
    }
  });
});

describe('marketplaceMineFilter', () => {
  test('narrows to the caller only when the filter is on', () => {
    expect(marketplaceMineFilter(resolveMarketplaceListQuery({ mine: '1' }), 'user_1')).toEqual({
      author: 'user_1',
    });
  });

  test('contributes nothing otherwise, so the accessible set is untouched', () => {
    for (const mine of ['0', 'true', '', undefined]) {
      expect(
        marketplaceMineFilter(resolveMarketplaceListQuery({ mine } as { mine?: string }), 'user_1'),
      ).toEqual({});
    }
  });
});

describe('mapMarketplaceListError', () => {
  test('maps both cursor failure kinds to the conflict response', () => {
    for (const failure of ['ordering-mismatch', 'unreadable'] as const) {
      const error = Object.assign(new Error(`cursor ${failure}`), {
        code: AGENT_SORT_CURSOR_ERROR_CODE,
      });
      expect(mapMarketplaceListError(error)).toEqual({
        status: 409,
        body: { error: 'cursor_ordering_mismatch' },
      });
    }
  });

  test('leaves unrelated failures on the controller error path', () => {
    expect(mapMarketplaceListError(new Error('database unavailable'))).toBeUndefined();
  });
});

describe('refreshMarketplaceTrending', () => {
  const setup = (acquired: boolean | Error = true, refreshed: unknown = { ranked: 1 }) => ({
    getAppConfig: jest.fn(async (): Promise<Pick<AppConfig, 'interfaceConfig'>> => ({})),
    acquireResourceLock: jest.fn(async () => {
      if (acquired instanceof Error) {
        throw acquired;
      }
      return acquired;
    }),
    releaseResourceLock: jest.fn(async () => true),
    refreshAgentUsage: jest.fn(async () => {
      if (refreshed instanceof Error) {
        throw refreshed;
      }
      return refreshed;
    }),
  });

  test('leaves every other sort alone', async () => {
    const deps = setup();
    for (const sort of ['newest', 'oldest', 'popular', 'author'] as const) {
      expect(await refreshMarketplaceTrending({ sort, ...deps })).toBe(false);
    }
    expect(await refreshMarketplaceTrending(deps)).toBe(false);
    expect(deps.getAppConfig).not.toHaveBeenCalled();
    expect(deps.acquireResourceLock).not.toHaveBeenCalled();
    expect(deps.refreshAgentUsage).not.toHaveBeenCalled();
  });

  test('re-scores a week of use at most once an hour by default', async () => {
    const deps = setup();
    expect(await refreshMarketplaceTrending({ sort: 'trending', ...deps })).toBe(true);
    expect(deps.acquireResourceLock).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'marketplace:trending', ttlMs: 60 * 60_000 }),
    );
    expect(deps.refreshAgentUsage).toHaveBeenCalledWith({ windowDays: 7 });
    expect(deps.releaseResourceLock).not.toHaveBeenCalled();
  });

  test('follows the configured window and refresh interval', async () => {
    const deps = setup();
    deps.getAppConfig.mockResolvedValue({
      interfaceConfig: { marketplace: { trending: { windowDays: 30, refreshMinutes: 15 } } },
    });
    await refreshMarketplaceTrending({ sort: 'trending', ...deps });
    expect(deps.acquireResourceLock).toHaveBeenCalledWith(
      expect.objectContaining({ ttlMs: 15 * 60_000 }),
    );
    expect(deps.refreshAgentUsage).toHaveBeenCalledWith({ windowDays: 30 });
  });

  test('keeps one lease per tenant', async () => {
    const deps = setup();
    await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
      refreshMarketplaceTrending({ sort: 'trending', ...deps }),
    );
    expect(deps.acquireResourceLock).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'marketplace:trending:tenant-a' }),
    );
  });

  test('skips the refresh while the last one is still fresh', async () => {
    const deps = setup(false);
    expect(await refreshMarketplaceTrending({ sort: 'trending', ...deps })).toBe(false);
    expect(deps.refreshAgentUsage).not.toHaveBeenCalled();
  });

  test('hands the lease back when the refresh fails, without failing the list', async () => {
    const deps = setup(true, new Error('aggregation failed'));
    expect(await refreshMarketplaceTrending({ sort: 'trending', ...deps })).toBe(false);
    const [{ key, ownerId }] = deps.acquireResourceLock.mock.calls[0] as unknown as [
      { key: string; ownerId: string },
    ];
    expect(deps.releaseResourceLock).toHaveBeenCalledWith({ key, ownerId });
  });

  test('does not refresh when the config cannot be read', async () => {
    const deps = setup();
    deps.getAppConfig.mockRejectedValue(new Error('config unavailable'));
    expect(await refreshMarketplaceTrending({ sort: 'trending', ...deps })).toBe(false);
    expect(deps.acquireResourceLock).not.toHaveBeenCalled();
    expect(deps.refreshAgentUsage).not.toHaveBeenCalled();
  });

  test('does not refresh when the lease cannot be read', async () => {
    const deps = setup(new Error('indexes not ready'));
    expect(await refreshMarketplaceTrending({ sort: 'trending', ...deps })).toBe(false);
    expect(deps.refreshAgentUsage).not.toHaveBeenCalled();
  });
});
