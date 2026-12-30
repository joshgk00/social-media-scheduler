import { onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiClient } from '../lib/api-client';
import type { CreateQueueInput, UpdateQueueInput } from '@sms/shared';
import type { QueueFormValues } from '../components/queues/ScheduleBuilder';

export interface QueueUpdate {
  id: string;
  input: UpdateQueueInput;
  draft?: Partial<QueueFormValues>;
}

class QueueRequestTimeout extends Error {}

export function isUnconfirmedSave(error: unknown) {
  // The server can commit before the connection drops or a gateway times out.
  if (error instanceof QueueRequestTimeout || error instanceof TypeError || error instanceof SyntaxError) {
    return true;
  }
  return error instanceof Error && 'status' in error && typeof error.status === 'number' &&
    (error.status === 408 || error.status >= 500);
}

async function withQueueDeadline<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new QueueRequestTimeout('The queue request timed out.'));
      controller.abort();
    }, 15_000);
  });
  try {
    // Some transports can still settle after cancellation.
    return await Promise.race([request(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

interface QueueProfile {
  displayName: string;
  handle?: string | null;
  platform: string;
}

export interface QueueListItem {
  id: string;
  name: string;
  profileId: string;
  scheduleMode: 'specific' | 'fixed' | 'variable';
  intervalType: string;
  intervalValue: number;
  intervalUnit: string;
  daysOfWeek: number[];
  hourSlots: number[];
  startDate: string | null;
  seasonalStart: string | null;
  seasonalEnd: string | null;
  seasonalRepeat: boolean;
  isRecycling: boolean;
  isPaused: boolean;
  notes: string | null;
  postCount: number;
  lastPublishedAt: string | null;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  profile?: QueueProfile;
}

interface QueueDetail extends QueueListItem {
  cursorPosition: number;
}

interface QueueConfig {
  name: string;
  profileId: string;
  scheduleMode: 'specific' | 'fixed' | 'variable';
  intervalType: string;
  intervalValue: number;
  intervalUnit: string;
  daysOfWeek: number[];
  hourSlots: number[];
  startDate: string | null;
  seasonalStart: string | null;
  seasonalEnd: string | null;
  seasonalRepeat: boolean;
  isRecycling: boolean;
  notes: string | null;
}

export interface QueueFilters {
  network?: string;
  status?: string;
}

export function useQueues(filters: QueueFilters = {}) {
  const params = new URLSearchParams();
  if (filters.network && filters.network !== 'all') params.set('network', filters.network);
  if (filters.status && filters.status !== 'all') params.set('status', filters.status);
  const queryString = params.toString();

  return useQuery({
    queryKey: ['queues', filters],
    queryFn: () => apiClient.get<QueueListItem[]>(`/api/queues${queryString ? `?${queryString}` : ''}`),
    staleTime: 15_000,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

export function useQueue(id: string) {
  return useQuery({
    queryKey: ['queues', id],
    queryFn: () => withQueueDeadline((signal) =>
      apiClient.get<QueueDetail>(`/api/queues/${id}`, { signal, cache: 'no-store' })),
    retry: false,
    staleTime: 15_000,
    enabled: !!id,
  });
}

export function useCreateQueue() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateQueueInput) =>
      apiClient.post<QueueDetail>('/api/queues', input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['queues'] });
    },
  });
}

export function useUpdateQueue() {
  const queryClient = useQueryClient();

  async function refresh(id: string) {
    // Invalidation can reuse a first load or leave an inactive request running.
    await queryClient.cancelQueries({ queryKey: ['queues', id], exact: true });
    void queryClient.invalidateQueries({ queryKey: ['queues'] });
  }

  return useMutation({
    mutationKey: ['queues', 'update'],
    // Never queue a stale write for automatic replay on reconnect.
    networkMode: 'always',
    retry: false,
    mutationFn: async ({ id, input }: QueueUpdate) => {
      if (!onlineManager.isOnline()) throw new Error('You’re offline. Reconnect before saving.');
      return withQueueDeadline(async (signal) => {
        const result = await apiClient.put<QueueDetail>(`/api/queues/${id}`, input, { signal });
        if (signal.aborted) await refresh(id);
        return result;
      });
    },
    onSuccess: (_data, { id }) => refresh(id),
    onError: async (error, { id }) => {
      if (!isUnconfirmedSave(error)) return;
      const detail = { queryKey: ['queues', id], exact: true };
      await queryClient.cancelQueries(detail);
      await queryClient.invalidateQueries({ ...detail, refetchType: 'none' });
    },
  });
}

export function useToggleQueuePaused() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, isPaused }: { id: string; isPaused: boolean }) =>
      apiClient.put<QueueDetail>(`/api/queues/${id}`, { isPaused }),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['queues'] });
      queryClient.invalidateQueries({ queryKey: ['queues', variables.id] });
    },
  });
}

export function useDeleteQueue() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiClient.delete<{ success: boolean }>(`/api/queues/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['queues'] });
    },
    onError: (error: Error) => {
      toast.error(error.message || 'Failed to delete queue');
    },
  });
}

export type { QueueDetail, QueueConfig };
