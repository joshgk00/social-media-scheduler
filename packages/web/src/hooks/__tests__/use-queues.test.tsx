import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/lib/api-client';

import { useQueue, useQueues, useToggleQueuePaused, useUpdateQueue } from '../use-queues';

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

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(apiClient, 'put').mockResolvedValue({ id: 'queue-1', isPaused: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useToggleQueuePaused', () => {
  it('sends the pause patch and invalidates queue caches', async () => {
    const { queryClient, Wrapper } = createWrapper();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useToggleQueuePaused(), {
      wrapper: Wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync({ id: 'queue-1', isPaused: true });
    });

    expect(apiClient.put).toHaveBeenCalledWith('/api/queues/queue-1', {
      isPaused: true,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['queues'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['queues', 'queue-1'],
    });
  });
});

describe('useUpdateQueue', () => {
  const id = 'queue-1';
  const detailUrl = '/api/queues/queue-1';
  const detailKey = ['queues', id];
  const configKey = ['queues', id, 'config'];
  const filters = { status: 'active' };
  const listKey = ['queues', filters];
  const original = { id, name: 'Original', postCount: 2 };
  const updated = { id, name: 'Updated', postCount: 7 };

  function setup() {
    const { queryClient, Wrapper } = createWrapper();
    // Keep inactive entries available after the last observer leaves.
    queryClient.setQueryDefaults(['queues'], { gcTime: Infinity });
    queryClient.setQueryData(detailKey, original);
    queryClient.setQueryData(listKey, [original]);
    queryClient.setQueryData(configKey, { name: original.name });
    vi.mocked(apiClient.put).mockResolvedValue({ id, name: updated.name });

    // Hold each GET separately so a cancelled refresh still counts as a start.
    const reads: { url: string; reply: (body: unknown, status?: number) => void }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      new Promise<Response>((resolve) => {
        reads.push({
          url: String(url),
          reply: (body, status = 200) => resolve(Response.json(body, { status })),
        });
      }),
    );

    const { result: update } = renderHook(useUpdateQueue, { wrapper: Wrapper });
    async function save(name = updated.name) {
      await act(async () => {
        await update.current.mutateAsync({ id, input: { name } });
      });
    }

    const observe = () => renderHook(() => useQueue(id), { wrapper: Wrapper });
    return { queryClient, Wrapper, reads, save, observe, update };
  }

  it('refreshes the open queue and filtered list once without delaying save', async () => {
    const { queryClient, Wrapper, reads, save, observe } = setup();
    const detail = observe();
    const list = renderHook(() => useQueues(filters), { wrapper: Wrapper });
    expect(reads).toHaveLength(0);

    await save();

    expect(apiClient.put).toHaveBeenCalledExactlyOnceWith(
      detailUrl, { name: updated.name }, { signal: expect.any(AbortSignal) },
    );
    expect(reads.map(({ url }) => url).sort()).toEqual([
      detailUrl,
      '/api/queues?status=active',
    ]);
    expect(queryClient.getQueryState(configKey)?.isInvalidated).toBe(true);
    expect(detail.result.current.data).toEqual(original);

    await act(async () => {
      for (const { url, reply } of reads) {
        reply(url === detailUrl ? updated : [updated]);
      }
    });
    await waitFor(() => {
      expect(detail.result.current.data).toEqual(updated);
      expect(list.result.current.data).toEqual([updated]);
    });
  });

  it('waits for detail cancellation before invalidating the queues', async () => {
    const { queryClient, update, observe, reads } = setup();
    observe();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const cancel = vi.spyOn(queryClient, 'cancelQueries').mockReturnValueOnce(held);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      update.current.mutate({ id, input: { name: updated.name } });
    });
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ queryKey: detailKey, exact: true });
    expect(invalidate).not.toHaveBeenCalled();

    await act(async () => release());
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: ['queues'] });
    expect(reads).toHaveLength(1);
    await act(async () => reads[0].reply(updated));
  });

  it('replaces an unfinished first load with one read after save', async () => {
    const { queryClient, reads, save, observe } = setup();
    queryClient.removeQueries({ queryKey: detailKey, exact: true });
    const detail = observe();
    expect(reads).toHaveLength(1);

    await save();

    expect(reads).toHaveLength(2);
    await act(async () => reads[0].reply(original));
    expect(queryClient.getQueryData(detailKey)).toBeUndefined();
    await act(async () => reads[1].reply(updated));
    await waitFor(() => expect(detail.result.current.data).toEqual(updated));
  });

  it('keeps an inactive queue stale when an earlier GET finishes after save', async () => {
    const { queryClient, reads, save, observe } = setup();
    queryClient.setQueryData(detailKey, original, { updatedAt: 1 });
    observe().unmount();
    expect(reads).toHaveLength(1);

    await save();

    expect(reads).toHaveLength(1);
    await act(async () => reads[0].reply({ ...original, postCount: 3 }));
    expect(queryClient.getQueryData(detailKey)).toEqual(original);
    expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(true);

    const detail = observe();
    expect(reads).toHaveLength(2);
    await act(async () => reads[1].reply(updated));
    await waitFor(() => expect(detail.result.current.data).toEqual(updated));
  });

  it('leaves pending reads for the config and another queue alone', async () => {
    const { queryClient, Wrapper, reads, save, observe } = setup();
    queryClient.setQueryData(detailKey, original, { updatedAt: 1 });
    observe().unmount();
    const other = renderHook(() => useQueue('queue-2'), { wrapper: Wrapper });
    const config = queryClient.fetchQuery({
      queryKey: configKey,
      queryFn: () => apiClient.get(`${detailUrl}/config`),
    });

    await save();

    expect(reads.map(({ url }) => url)).toEqual([
      detailUrl,
      '/api/queues/queue-2',
      `${detailUrl}/config`,
    ]);
    const otherQueue = { ...original, id: 'queue-2' };
    await act(async () => {
      reads[0].reply(original);
      reads[1].reply(otherQueue);
      reads[2].reply({ name: 'Copied' });
    });
    expect(await config).toEqual({ name: 'Copied' });
    await waitFor(() => expect(other.result.current.data).toEqual(otherQueue));
  });

  it('marks an inactive queue stale and refreshes it on return', async () => {
    const { queryClient, reads, save, observe } = setup();
    observe().unmount();
    await save();
    expect(reads).toHaveLength(0);
    expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(true);

    const detail = observe();
    expect(reads).toHaveLength(1);
    await act(async () => reads[0].reply(updated));
    await waitFor(() => expect(detail.result.current.data).toEqual(updated));
  });

  it('leaves cached data fresh when the save fails', async () => {
    const { queryClient, reads, save, observe } = setup();
    observe();
    vi.mocked(apiClient.put).mockRejectedValueOnce(new Error('Save failed'));

    await expect(save()).rejects.toThrow('Save failed');

    expect(reads).toHaveLength(0);
    expect(queryClient.getQueryData(detailKey)).toEqual(original);
    for (const key of [detailKey, listKey, configKey]) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    }
  });

  it('keeps a pending read when the save fails', async () => {
    const { queryClient, reads, save, observe } = setup();
    queryClient.removeQueries({ queryKey: detailKey, exact: true });
    const detail = observe();
    vi.mocked(apiClient.put).mockRejectedValueOnce(new Error('Save failed'));

    await expect(save()).rejects.toThrow('Save failed');

    expect(reads).toHaveLength(1);
    await act(async () => reads[0].reply(original));
    await waitFor(() => expect(detail.result.current.data).toEqual(original));
  });

  it('keeps the previous count if the refresh fails after a successful save', async () => {
    const { reads, save, observe } = setup();
    const detail = observe();
    await save();
    expect(reads).toHaveLength(1);

    await act(async () => reads[0].reply({ error: 'Read failed' }, 500));
    await waitFor(() => expect(detail.result.current.isRefetchError).toBe(true));
    expect(detail.result.current.data).toEqual(original);
  });

  it('ignores an older refresh that finishes after the next save', async () => {
    const { queryClient, reads, save, observe } = setup();
    const detail = observe();
    vi.mocked(apiClient.put).mockResolvedValueOnce({ id, name: 'First' });
    await save('First');
    await save();
    expect(reads).toHaveLength(2);

    await act(async () => reads[1].reply(updated));
    await waitFor(() => expect(detail.result.current.data).toEqual(updated));
    await act(async () => reads[0].reply({ id, name: 'First', postCount: 3 }));
    expect(queryClient.getQueryData(detailKey)).toEqual(updated);
  });
});
