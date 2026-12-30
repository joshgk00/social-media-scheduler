import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/lib/api-client';
import { toNotificationRow } from '@/lib/notification-display';
import { NotificationsPage } from '../NotificationsPage';

vi.mock('@/lib/api-client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const unread = toNotificationRow({ id: 'unread', title: 'Unread message' });
const list = { rows: [unread], page: 1, pageSize: 25, total: 1 };
const getList = vi.fn<() => Promise<typeof list>>();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderPage(cached?: typeof list) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['notifications', 'unreadCount'], { count: 1 });
  if (cached) client.setQueryData(['notifications', { page: 1 }], cached);

  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <NotificationsPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return screen.getByRole('button', { name: 'Clear read' });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(apiClient.get).mockImplementation(async (path) => {
    if (path === '/api/notifications/unread-count') return { count: 1 };
    return getList();
  });
  vi.mocked(apiClient.post).mockResolvedValue({ ok: true, deleted: 1 });
});

afterEach(() => {
  onlineManager.setOnline(true);
});

describe('NotificationsPage queries', () => {
  it('retries only the list if the refresh after Clear read fails during the first load', async () => {
    const first = deferred<typeof list>();
    getList
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error('Server detail'))
      .mockResolvedValueOnce(list);

    fireEvent.click(renderPage());

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load notifications.');
    await act(async () => first.resolve(list));
    expect(screen.queryByText(unread.title)).toBeNull();
    expect(screen.queryByText('Server detail')).toBeNull();
    expect(screen.queryByText("You're all caught up")).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText(unread.title)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getList).toHaveBeenCalledTimes(3);
    expect(apiClient.get).toHaveBeenCalledTimes(4);
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('keeps cached rows visible and shares a pending retry between clicks', async () => {
    const retry = deferred<typeof list>();
    getList.mockRejectedValueOnce(new Error('Server detail')).mockReturnValue(retry.promise);

    fireEvent.click(renderPage(list));

    expect(await screen.findByRole('alert')).toHaveTextContent('This list may be out of date.');
    expect(screen.getByText(unread.title)).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Try again' });
    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => retry.resolve(list));

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(getList).toHaveBeenCalledTimes(2);
  });

  it('waits for a connection and resumes the paused refresh on reconnect', async () => {
    const first = deferred<typeof list>();
    getList.mockReturnValueOnce(first.promise).mockResolvedValueOnce(list);
    vi.mocked(apiClient.post).mockImplementationOnce(async () => {
      onlineManager.setOnline(false);
      return { ok: true, deleted: 1 };
    });

    fireEvent.click(renderPage());

    expect(await screen.findByRole('status')).toHaveTextContent('Waiting for a connection');
    await act(async () => first.resolve(list));
    expect(screen.queryByText(unread.title)).toBeNull();
    expect(screen.queryByText("You're all caught up")).toBeNull();
    expect(getList).toHaveBeenCalledTimes(1);
    await act(async () => onlineManager.setOnline(true));

    expect(await screen.findByText(unread.title)).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    expect(getList).toHaveBeenCalledTimes(2);
  });

  it('blocks repeated clicks until Clear read settles and allows retry after failure', async () => {
    getList.mockResolvedValue(list);
    const deletion = deferred<never>();
    vi.mocked(apiClient.post).mockReturnValueOnce(deletion.promise);
    const clear = renderPage();

    fireEvent.click(clear);
    fireEvent.click(clear);
    await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(1));
    expect(clear).toBeDisabled();
    await act(async () => deletion.reject(new Error('Server detail')));

    expect(clear).toBeEnabled();
    expect(toast.error).toHaveBeenCalledWith('Could not clear read notifications');
    expect(getList).toHaveBeenCalledTimes(1);
    expect(screen.getByText(unread.title)).toBeInTheDocument();
  });
});
