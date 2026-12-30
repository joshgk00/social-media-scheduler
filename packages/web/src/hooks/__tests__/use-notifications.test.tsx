import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/lib/api-client';
import { toNotificationRow } from '@/lib/notification-display';

import {
  useEmailLogs,
  useClearRead,
  useMarkAllRead,
  useMarkRead,
  useNotificationPrefs,
  useNotifications,
  useUnreadCount,
  useUpdateNotificationPrefs,
} from '../use-notifications';

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
  },
}));

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });

  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  }

  return { queryClient, Wrapper };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const countKey = ['notifications', 'unreadCount'];
const countUrl = '/api/notifications/unread-count';
const bellUrl = '/api/notifications?page=1&pageSize=4';
const refreshPaths = [countUrl, bellUrl, '/api/notifications?page=1'].sort();
const bellFilters = { page: 1, pageSize: 4 };
const pageFilters = { page: 1 };
const bellKey = ['notifications', bellFilters];
const pageKey = ['notifications', pageFilters];
const previousRead = '2026-01-01T12:00:00.000Z';
const rows = [
  toNotificationRow({ id: 'notification-1', title: 'First' }),
  toNotificationRow({ id: 'notification-2', title: 'Second' }),
  toNotificationRow({ id: 'notification-3', title: 'Third', readAt: previousRead }),
];

function list(pageSize: number, notifications = rows) {
  return { rows: notifications, page: 1, pageSize, total: notifications.length };
}

function getPaths() {
  return vi.mocked(apiClient.get).mock.calls.map(([path]) => path).sort();
}

function useNotificationWrites() {
  const markRead = useMarkRead();
  const markAllRead = useMarkAllRead();
  const clearRead = useClearRead();
  return {
    markRead: (id = 'notification-1') => markRead.mutateAsync(id),
    markAllRead: () => markAllRead.mutateAsync(),
    clearRead: () => clearRead.mutateAsync(),
  };
}

function mountCount(initialCount?: number) {
  const { queryClient, Wrapper } = createWrapper();
  if (initialCount !== undefined) queryClient.setQueryData(countKey, { count: initialCount });
  const { result, unmount } = renderHook(() => ({ count: useUnreadCount(), ...useNotificationWrites() }), {
    wrapper: Wrapper,
  });
  return { queryClient, result, unmount };
}

function mountBellAndPage() {
  const { queryClient, Wrapper } = createWrapper();
  queryClient.setQueryData(countKey, { count: 2 });
  queryClient.setQueryData(bellKey, list(4));
  queryClient.setQueryData(pageKey, list(25));
  const { result } = renderHook(
    () => ({
      bellCount: useUnreadCount(),
      bell: useNotifications(bellFilters),
      pageCount: useUnreadCount(),
      page: useNotifications(pageFilters),
      ...useNotificationWrites(),
    }),
    { wrapper: Wrapper },
  );
  expect(apiClient.get).not.toHaveBeenCalled();
  return { queryClient, result };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiClient.get).mockResolvedValue({ rows: [], page: 1, pageSize: 25, total: 0 });
  vi.mocked(apiClient.post).mockResolvedValue({ ok: true });
  vi.mocked(apiClient.patch).mockResolvedValue({ ok: true });
});

describe('use-notifications hooks', () => {
  it('fetches unread count through the unread-count endpoint', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({ count: 0 });
    const { Wrapper } = createWrapper();

    renderHook(() => useUnreadCount(), { wrapper: Wrapper });

    await waitFor(() =>
      expect(apiClient.get).toHaveBeenCalledWith('/api/notifications/unread-count', { cache: 'no-store' }),
    );
  });

  it('builds list and email-log query strings from filters', async () => {
    const { Wrapper } = createWrapper();

    renderHook(() => useNotifications({ eventType: ['publish_failed'], readStatus: 'unread', page: 1 }), {
      wrapper: Wrapper,
    });
    renderHook(() => useEmailLogs({ eventType: ['publish_failed'], status: 'failed', recipient: 'example.com' }), {
      wrapper: Wrapper,
    });

    await waitFor(() => {
      expect(apiClient.get).toHaveBeenCalledWith(
        '/api/notifications?readStatus=unread&page=1&eventTypes=publish_failed',
        { cache: 'no-store' },
      );
      expect(apiClient.get).toHaveBeenCalledWith(
        '/api/email-logs?eventType=publish_failed&status=failed&recipient=example.com',
      );
    });
  });

  it('marks inactive lists and counts stale after each write without fetching them', async () => {
    const { queryClient, Wrapper } = createWrapper();
    queryClient.setQueryDefaults(['notifications'], { gcTime: Infinity });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(useNotificationWrites, { wrapper: Wrapper });

    for (const write of [result.current.markRead, result.current.markAllRead, result.current.clearRead]) {
      queryClient.setQueryData(countKey, { count: 2 });
      queryClient.setQueryData(bellKey, list(4));
      await act(() => write());
      expect(queryClient.getQueryState(countKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(bellKey)?.isInvalidated).toBe(true);
    }

    expect(apiClient.post).toHaveBeenCalledWith('/api/notifications/notification-1/read');
    expect(apiClient.post).toHaveBeenCalledWith('/api/notifications/read-all');
    expect(apiClient.post).toHaveBeenCalledWith('/api/notifications/clear-read');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notifications'] });
    expect(apiClient.get).not.toHaveBeenCalled();
  });

  describe.each(['markRead', 'markAllRead', 'clearRead'] as const)('%s', (action) => {
    it('refreshes the shared count and each active list once', async () => {
      const { result } = mountBellAndPage();
      const count = deferred<{ count: number }>();
      const latest = [toNotificationRow({ id: 'new', title: 'New' })];
      vi.mocked(apiClient.get).mockImplementation(async (path) =>
        path === countUrl ? count.promise : list(path === bellUrl ? 4 : 25, latest),
      );

      await act(() => result.current[action]());
      expect(getPaths()).toEqual(refreshPaths);
      await act(async () => count.resolve({ count: 1 }));
      await waitFor(() => {
        expect(result.current.bellCount.data).toEqual({ count: 1 });
        expect(result.current.pageCount.data).toEqual({ count: 1 });
        expect(result.current.bell.data).toEqual(list(4, latest));
        expect(result.current.page.data).toEqual(list(25, latest));
      });
    });

    it('handles an initial count request with no cached data', async () => {
      // The refetch after Mark all can hide a missing cancellation by replacing the initial GET.
      const timings = action === 'markAllRead' ? ['during POST', 'after POST'] : ['after POST'];
      for (const timing of timings) {
        const initial = deferred<{ count: number }>();
        vi.mocked(apiClient.get).mockClear().mockReturnValueOnce(initial.promise).mockResolvedValue({ count: 1 });
        const { result, queryClient, unmount } = mountCount();
        expect(getPaths()).toEqual([countUrl]);

        if (timing === 'during POST') {
          const post = deferred<{ ok: boolean; updated: number }>();
          vi.mocked(apiClient.post).mockReturnValueOnce(post.promise);
          let write!: Promise<unknown>;
          await act(async () => {
            write = result.current.markAllRead();
          });
          expect(apiClient.post).toHaveBeenCalledWith('/api/notifications/read-all');
          expect(queryClient.getQueryData(countKey)).toEqual({ count: 0 });
          await act(async () => initial.resolve({ count: 3 }));
          expect(queryClient.getQueryData(countKey)).toEqual({ count: 0 });
          expect(getPaths()).toEqual([countUrl]);
          await act(async () => {
            post.resolve({ ok: true, updated: 3 });
            await write;
          });
        } else {
          await act(() => result.current[action]());
        }

        // Both mark actions cancel the initial request. Clear read shares it until data exists.
        expect(getPaths()).toEqual(action === 'clearRead' ? [countUrl] : [countUrl, countUrl]);
        if (timing === 'after POST') await act(async () => initial.resolve({ count: 3 }));
        await waitFor(() => expect(result.current.count.data?.count).toBe(action === 'clearRead' ? 3 : 1));
        unmount();
      }
    });

    it('preserves optimistic edits, rollback and the refresh policy on failure', async () => {
      const { result, queryClient } = mountBellAndPage();
      const post = deferred<never>();
      const refresh = deferred<void>();
      vi.mocked(apiClient.post).mockReturnValue(post.promise);
      vi.mocked(apiClient.get).mockImplementation(async (path) => {
        await refresh.promise;
        return path === countUrl ? { count: 1 } : list(path === bellUrl ? 4 : 25);
      });

      let write!: Promise<unknown>;
      await act(async () => {
        write = result.current[action]();
      });
      const pendingRows = [
        { readAt: action === 'clearRead' ? null : expect.any(String) },
        { readAt: action === 'markAllRead' ? expect.any(String) : null },
        { readAt: previousRead },
      ];
      expect(queryClient.getQueryData(bellKey)).toMatchObject({ rows: pendingRows });
      expect(queryClient.getQueryData(pageKey)).toMatchObject({ rows: pendingRows });
      expect(queryClient.getQueryData(countKey)).toEqual({ count: action === 'markAllRead' ? 0 : 2 });
      expect(apiClient.get).not.toHaveBeenCalled();

      await act(async () => {
        post.reject(new Error('Write failed'));
        await expect(write).rejects.toThrow('Write failed');
      });
      expect(queryClient.getQueryData(bellKey)).toEqual(list(4));
      expect(queryClient.getQueryData(pageKey)).toEqual(list(25));
      expect(queryClient.getQueryData(countKey)).toEqual({ count: 2 });
      expect(getPaths()).toEqual(action === 'clearRead' ? [] : refreshPaths);
      await act(async () => refresh.resolve());
      expect(queryClient.getQueryData(countKey)).toEqual({ count: action === 'clearRead' ? 2 : 1 });
    });
  });

  it('discards the first list response if Clear read succeeds while the page loads', async () => {
    const { queryClient, Wrapper } = createWrapper();
    const first = deferred<ReturnType<typeof list>>();
    const count = deferred<{ count: number }>();
    const remaining = list(25, rows.filter((row) => row.readAt === null));
    vi.mocked(apiClient.get)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(count.promise)
      .mockResolvedValue(remaining);
    const { result } = renderHook(
      () => ({ page: useNotifications(pageFilters), count: useUnreadCount(), clear: useClearRead() }),
      { wrapper: Wrapper },
    );

    expect(getPaths()).toEqual(['/api/notifications?page=1', countUrl].sort());
    await act(() => result.current.clear.mutateAsync());
    await act(async () => {
      first.resolve(list(25));
      count.resolve({ count: remaining.total });
    });

    await waitFor(() => expect(result.current.page.data).toEqual(remaining));
    expect(queryClient.getQueryData(pageKey)).toEqual(remaining);
    expect(queryClient.getQueryData(countKey)).toEqual({ count: remaining.total });
    expect(getPaths()).toEqual(['/api/notifications?page=1', '/api/notifications?page=1', countUrl].sort());
  });

  it('keeps a list stale when its pending refresh completes after leaving and clearing read rows', async () => {
    const { queryClient, Wrapper } = createWrapper();
    queryClient.setQueryDefaults(['notifications'], { gcTime: Infinity });
    const pending = deferred<ReturnType<typeof list>>();
    const remaining = list(25, rows.filter((row) => row.readAt === null));
    queryClient.setQueryData(pageKey, list(25));
    vi.mocked(apiClient.get).mockReturnValueOnce(pending.promise).mockResolvedValue(remaining);
    const page = renderHook(() => useNotifications(pageFilters), { wrapper: Wrapper });
    const clear = renderHook(useClearRead, { wrapper: Wrapper });
    const refresh = page.result.current.refetch();
    page.unmount();

    await act(() => clear.result.current.mutateAsync());
    pending.resolve(list(25));
    await refresh;
    expect(queryClient.getQueryState(pageKey)?.isInvalidated).toBe(true);
    expect(apiClient.get).toHaveBeenCalledTimes(1);

    const reopened = renderHook(() => useNotifications(pageFilters), { wrapper: Wrapper });
    await waitFor(() => expect(reopened.result.current.data).toEqual(remaining));
    expect(apiClient.get).toHaveBeenCalledTimes(2);
  });

  it('keeps the latest count when writes and their refreshes finish in reverse order', async () => {
    const { result, queryClient } = mountCount(2);
    const firstWrite = deferred<{ ok: boolean }>();
    const firstRead = deferred<{ count: number }>();
    vi.mocked(apiClient.post).mockReturnValueOnce(firstWrite.promise);
    vi.mocked(apiClient.get).mockReturnValueOnce(firstRead.promise).mockResolvedValue({ count: 0 });

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = result.current.markRead('notification-1');
    });
    await act(() => result.current.markRead('notification-2'));
    expect(getPaths()).toEqual([countUrl]);
    await act(async () => {
      firstWrite.resolve({ ok: true });
      await pending;
    });
    expect(getPaths()).toEqual([countUrl, countUrl]);
    await waitFor(() => expect(result.current.count.data?.count).toBe(0));
    await act(async () => firstRead.resolve({ count: 1 }));
    expect(queryClient.getQueryData(countKey)).toEqual({ count: 0 });
  });

  it('retains the cached count if the refresh fails after a successful mark', async () => {
    const { result, queryClient } = mountCount(2);
    vi.mocked(apiClient.get).mockRejectedValue(new Error('Count failed'));

    await act(() => result.current.markRead());
    expect(getPaths()).toEqual([countUrl]);
    expect(queryClient.getQueryState(countKey)).toMatchObject({ status: 'error', data: { count: 2 } });
  });

  it('invalidates notification prefs after preferences update', async () => {
    const { queryClient, Wrapper } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const prefsHook = renderHook(() => useNotificationPrefs(), { wrapper: Wrapper });
    const updatePrefsHook = renderHook(() => useUpdateNotificationPrefs(), { wrapper: Wrapper });

    await waitFor(() => expect(prefsHook.result.current.isSuccess).toBe(true));
    await act(async () => {
      await updatePrefsHook.result.current.mutateAsync([
        { eventType: 'publish_failed', inAppEnabled: true, emailEnabled: false },
      ]);
    });

    expect(apiClient.patch).toHaveBeenCalledWith('/api/users/me/notification-prefs', {
      prefs: [{ eventType: 'publish_failed', inAppEnabled: true, emailEnabled: false }],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['notification-prefs'] });
  });
});
