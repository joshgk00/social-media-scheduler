import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { apiClient } from '@/lib/api-client';
import QueueFormPage from '../QueueFormPage';
import QueueOverviewPage from '../QueueOverviewPage';

const id = 'queue-1';
const key = ['queues', id];
const original = {
  id, name: 'Original', profileId: 'one', postCount: 2, scheduleMode: 'specific',
  intervalType: 'fixed', intervalValue: 1, intervalUnit: 'hours',
  daysOfWeek: [1, 2], hourSlots: [8], isRecycling: false, seasonalRepeat: false,
  startDate: '2027-01-04', notes: '',
};
const saved = { ...original, name: 'Renamed' };
const name = () => screen.getByLabelText('Queue name');
const notes = () => screen.getByPlaceholderText(/Optional notes about/);
const save = () => screen.getByRole('button', { name: 'Save Queue' });
const check = () => screen.getByRole('button', { name: 'Check saved settings' });

async function reachDeadline() {
  await act(async () => vi.advanceTimersByTimeAsync(15_010));
  vi.useRealTimers();
}

function setup(stale = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  client.setQueryData(key, original, { updatedAt: stale ? 1 : Date.now() });
  client.setQueryData(['queues', 'queue-2'], { ...original, id: 'queue-2', name: 'Other' });
  client.setQueryData(['auth', 'me'], { timezone: 'UTC' });
  client.setQueryData(['profiles'], [{ id: 'one', displayName: 'One' }, { id: 'two', displayName: 'Two' }]);
  client.setQueryData(['queue-posts', id, { limit: 4 }], []);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const put = vi.spyOn(apiClient, 'put').mockResolvedValue({ id, name: saved.name });
  const reads: Array<(data: unknown, status?: number) => void> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((path) => {
    expect(path).toBe('/api/queues/queue-1');
    return new Promise<Response>((resolve) => {
      reads.push((data, status = 200) => resolve(Response.json(data, { status })));
    });
  });

  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/away', '/queues/queue-1/edit']}>
        <Link to="/away">Leave</Link>
        <Link to="/queues/queue-2/edit">Switch queues</Link>
        <Routes>
          <Route path="/queues/:id/edit" element={<QueueFormPage />} />
          <Route path="/queues/:id" element={<QueueOverviewPage />} />
          <Route path="/away" element={<Link to="/queues/queue-1/edit">Return</Link>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, put, reads };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  onlineManager.setOnline(true);
});

it('waits for the saved queue on re-entry before submitting a notes-only edit', async () => {
  const { put, reads } = setup();
  fireEvent.change(name(), { target: { value: saved.name } });
  fireEvent.click(save());
  fireEvent.click(await screen.findByRole('link', { name: 'Edit queue' }));
  expect(reads).toHaveLength(1);
  expect(screen.queryByLabelText('Queue name')).toBeNull();

  await act(async () => reads[0](saved));
  await waitFor(() => expect(name()).toHaveValue(saved.name));
  let finish!: () => void;
  put.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ id, name: saved.name, notes: 'Second edit' });
  }));
  fireEvent.change(notes(), { target: { value: 'Second edit' } });
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('link', { name: 'Leave' }));
  const back = await screen.findByRole('link', { name: 'Return' });
  await act(async () => finish());
  expect(reads).toHaveLength(1);

  fireEvent.click(back);
  await waitFor(() => expect(reads).toHaveLength(2));
  expect(screen.queryByLabelText('Queue name')).toBeNull();
  await act(async () => reads[1]({ error: 'Read failed' }, 500));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load');
  expect(screen.queryByRole('button', { name: 'Save Queue' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await act(async () => reads[2]({ ...saved, notes: 'Second edit' }));
  await waitFor(() => expect(notes()).toHaveValue('Second edit'));
  fireEvent.change(notes(), { target: { value: 'Third edit' } });
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledTimes(3));
  expect(put).toHaveBeenLastCalledWith('/api/queues/queue-1', expect.objectContaining({
    name: saved.name, notes: 'Third edit',
  }), { signal: expect.any(AbortSignal) });
});

it('keeps dirty fields, refreshes clean ones and blocks submission during a refresh', async () => {
  const { client, put, reads } = setup();
  fireEvent.change(notes(), { target: { value: 'My draft' } });
  fireEvent.change(screen.getByLabelText('Select a profile'), { target: { value: 'two' } });
  fireEvent.change(screen.getByLabelText(/Start date/), { target: { value: '' } });
  await act(async () => {
    void client.invalidateQueries({ queryKey: key, exact: true });
    fireEvent.submit(name().closest('form')!);
  });
  await waitFor(() => expect(save()).toBeDisabled());
  expect(put).not.toHaveBeenCalled();
  await act(async () => reads[0]({ ...saved, notes: 'Server notes' }));
  await waitFor(() => expect(name()).toHaveValue(saved.name));
  expect(notes()).toHaveValue('My draft');
  expect(screen.getByLabelText('Select a profile')).toHaveValue('two');
  expect(screen.getByLabelText(/Start date/)).toHaveValue('');
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledOnce());
  expect(put.mock.calls[0][1]).toMatchObject({
    name: saved.name, notes: 'My draft', profileId: 'two', startDate: undefined,
  });
});

it('waits for a paused read to resume and starts a clean draft when the queue changes', async () => {
  onlineManager.setOnline(false);
  const { reads } = setup(true);
  expect(await screen.findByRole('alert')).toHaveTextContent(/offline/i);
  expect(screen.queryByLabelText('Queue name')).toBeNull();
  expect(reads).toHaveLength(0);
  await act(async () => onlineManager.setOnline(true));
  expect(reads).toHaveLength(1);
  await act(async () => reads[0](saved));
  await waitFor(() => expect(name()).toHaveValue(saved.name));
  fireEvent.change(notes(), { target: { value: 'My draft' } });
  fireEvent.click(screen.getByRole('link', { name: 'Switch queues' }));
  await waitFor(() => expect(name()).toHaveValue('Other'));
  expect(notes()).toHaveValue('');
});

it('waits for a previous save of this queue while leaving other queues editable', async () => {
  const { put, reads } = setup();
  let finish!: () => void;
  put.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve(saved);
  }));
  fireEvent.change(name(), { target: { value: saved.name } });
  await act(async () => {
    fireEvent.submit(name().closest('form')!);
    fireEvent.submit(name().closest('form')!);
  });
  expect(put).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('link', { name: 'Switch queues' }));
  await waitFor(() => expect(name()).toHaveValue('Other'));
  expect(save()).toBeEnabled();
  fireEvent.click(screen.getByRole('link', { name: 'Leave' }));
  fireEvent.click(await screen.findByRole('link', { name: 'Return' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Loading queue');
  expect(screen.queryByLabelText('Queue name')).toBeNull();
  expect(reads).toHaveLength(0);
  await act(async () => finish());
  expect(reads).toHaveLength(1);
  expect(screen.queryByLabelText('Queue name')).toBeNull();
  await act(async () => reads[0](saved));
  await waitFor(() => expect(name()).toHaveValue(saved.name));
  expect(save()).toBeEnabled();
});

it('times out a stalled refresh, keeps edits and ignores the old read after retry', async () => {
  const { client, put, reads } = setup();
  fireEvent.change(notes(), { target: { value: 'Local note' } });
  vi.useFakeTimers();
  await act(async () => {
    void client.invalidateQueries({ queryKey: key, exact: true });
  });
  const init = vi.mocked(fetch).mock.calls[0][1]!;
  expect(init.cache).toBe('no-store');
  expect(init.signal?.aborted).toBe(false);
  await reachDeadline();
  expect(init.signal?.aborted).toBe(true);
  expect(save()).toBeDisabled();
  expect(notes()).toHaveValue('Local note');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(reads).toHaveLength(2);
  await act(async () => reads[1](saved));
  await waitFor(() => expect(save()).toBeEnabled());
  await act(async () => reads[0](original));
  expect(name()).toHaveValue(saved.name);
  expect(notes()).toHaveValue('Local note');
  expect(put).not.toHaveBeenCalled();
});

it('checks a timed-out save without replaying it and refreshes again on a late success', async () => {
  const { put, reads } = setup();
  let finish!: () => void;
  put.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ ...original, notes: 'Local note' });
  }));
  fireEvent.change(notes(), { target: { value: 'Local note' } });
  vi.useFakeTimers();
  await act(async () => fireEvent.click(save()));
  const signal = put.mock.calls[0][2]!.signal!;
  expect(signal.aborted).toBe(false);
  await reachDeadline();
  expect(signal.aborted).toBe(true);
  expect(screen.getByRole('alert')).toHaveTextContent('couldn’t confirm');
  expect(save()).toBeDisabled();
  expect(reads).toHaveLength(0);
  await act(async () => fireEvent.submit(name().closest('form')!));
  expect(put).toHaveBeenCalledOnce();
  fireEvent.click(check());
  await act(async () => reads[0](original));
  await waitFor(() => expect(save()).toBeEnabled());
  expect(screen.getByRole('alert')).toHaveTextContent('differ for Internal notes');
  expect(notes()).toHaveValue('Local note');
  fireEvent.change(notes(), { target: { value: 'A newer draft' } });
  await act(async () => finish());
  await waitFor(() => expect(save()).toBeDisabled());
  expect(reads).toHaveLength(2);
  await act(async () => reads[1]({ ...saved, notes: 'Local note' }));
  await waitFor(() => expect(save()).toBeEnabled());
  expect(name()).toHaveValue(saved.name);
  expect(notes()).toHaveValue('A newer draft');
  expect(screen.getByRole('alert')).toHaveTextContent('match the edits you sent');
  expect(put).toHaveBeenCalledOnce();
});

it('restores only edited fields when the save times out after leaving the editor', async () => {
  const { put, reads } = setup();
  put.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.change(notes(), { target: { value: 'Unsaved note' } });
  fireEvent.change(screen.getByLabelText('Publish time 1'), { target: { value: '11:00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Weekdays' }));
  vi.useFakeTimers();
  await act(async () => fireEvent.click(save()));
  fireEvent.click(screen.getByRole('link', { name: 'Leave' }));
  await reachDeadline();
  expect(reads).toHaveLength(0);
  fireEvent.click(screen.getByRole('link', { name: 'Return' }));
  expect(screen.queryByLabelText('Queue name')).toBeNull();
  await act(async () => reads[0]({ ...saved, notes: 'Server note', hourSlots: [9] }));
  await waitFor(() => expect(name()).toHaveValue(saved.name));
  expect(notes()).toHaveValue('Unsaved note');
  expect(screen.getByLabelText('Publish time 1')).toHaveValue('11:00');
  expect(screen.getByRole('checkbox', { name: 'Friday' })).toBeChecked();
  expect(put).toHaveBeenCalledOnce();
});

it.each([
  ['lost connection', new TypeError('Connection lost')],
  ['truncated response', new SyntaxError('Invalid JSON')],
  ['gateway timeout', Object.assign(new Error('Timeout'), { status: 504 })],
] as const)('keeps the draft after a %s and a failed check until a fresh read succeeds', async (_, error) => {
  const { put, reads } = setup();
  put.mockRejectedValueOnce(error);
  fireEvent.change(notes(), { target: { value: 'Draft' } });
  fireEvent.click(save());
  await waitFor(() => expect(check()).toBeEnabled());
  fireEvent.click(check());
  await act(async () => reads[0]({}, 503));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled());
  expect(save()).toBeDisabled();
  expect(notes()).toHaveValue('Draft');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await act(async () => reads[1](saved));
  await waitFor(() => expect(save()).toBeEnabled());
  expect(name()).toHaveValue(saved.name);
  expect(notes()).toHaveValue('Draft');
  expect(put).toHaveBeenCalledOnce();
});

it('does not queue an offline save for replay when the browser reconnects', async () => {
  const { put } = setup();
  fireEvent.change(notes(), { target: { value: 'Offline draft' } });
  await act(async () => onlineManager.setOnline(false));
  fireEvent.click(save());
  expect(await screen.findByRole('alert')).toHaveTextContent(/offline/i);
  expect(put).not.toHaveBeenCalled();
  await act(async () => onlineManager.setOnline(true));
  expect(put).not.toHaveBeenCalled();
  expect(notes()).toHaveValue('Offline draft');
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledOnce());
});

it('still offers a fresh read if an uncertain save leaves the mutation cache', async () => {
  const { client, put, reads } = setup();
  let fail!: () => void;
  put.mockReturnValueOnce(new Promise((_, reject) => {
    fail = () => reject(new TypeError('Connection lost'));
  }));
  fireEvent.change(notes(), { target: { value: 'Local note' } });
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('link', { name: 'Leave' }));
  fireEvent.click(await screen.findByRole('link', { name: 'Return' }));
  await act(async () => fail());
  await waitFor(() => expect(check()).toBeEnabled());
  expect(reads).toHaveLength(0);

  // A mutation without an observer expires while the queue query remains active.
  const cache = client.getMutationCache();
  const expired = cache.getAll().find((item) => item.state.status === 'error')!;
  await act(async () => cache.remove(expired));
  expect(cache.getAll()).toHaveLength(0);
  expect(screen.queryByLabelText('Queue name')).toBeNull();
  fireEvent.click(check());
  await act(async () => reads[0](saved));
  await waitFor(() => expect(save()).toBeEnabled());
  expect(name()).toHaveValue(saved.name);
  expect(notes()).toHaveValue('Local note');
  expect(put).toHaveBeenCalledOnce();
});

it('does not restore a discarded rename on a notes-only edit after Cancel', async () => {
  const { put, reads } = setup();
  for (const rename of ['First rename', 'Second rename']) {
    put.mockRejectedValueOnce(new TypeError('Connection lost'));
    fireEvent.change(name(), { target: { value: rename } });
    fireEvent.click(save());
    await waitFor(() => expect(check()).toBeEnabled());
    fireEvent.click(check());
    await waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => reads.shift()!(original));
    await waitFor(() => expect(save()).toBeEnabled());
    expect(name()).toHaveValue(rename);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(await screen.findByRole('link', { name: 'Return' }));
  await waitFor(() => expect(name()).toHaveValue(original.name));
  fireEvent.change(notes(), { target: { value: 'Notes only' } });
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledTimes(3));
  expect(put.mock.calls[2][1]).toMatchObject({ name: original.name, notes: 'Notes only' });
});

it('keeps a newer draft on screen when a slow save succeeds', async () => {
  const { put, reads } = setup();
  let finish!: () => void;
  put.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve(saved);
  }));
  fireEvent.change(name(), { target: { value: saved.name } });
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledOnce());
  fireEvent.change(notes(), { target: { value: 'Written during save' } });
  await act(async () => finish());
  await waitFor(() => expect(reads).toHaveLength(1));
  await act(async () => reads[0](saved));
  await waitFor(() => expect(notes()).toHaveValue('Written during save'));
  expect(save()).toBeEnabled();
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
  expect(put.mock.calls[1][1]).toMatchObject({ name: saved.name, notes: 'Written during save' });
});

it('retains a name changed back to its original value during a successful save', async () => {
  const { put, reads } = setup();
  let finish!: () => void;
  put.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve(saved);
  }));
  fireEvent.change(name(), { target: { value: saved.name } });
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledOnce());
  fireEvent.change(name(), { target: { value: original.name } });
  await act(async () => finish());
  await waitFor(() => expect(reads).toHaveLength(1));
  await act(async () => reads[0](saved));
  await waitFor(() => expect(name()).toHaveValue(original.name));
  expect(save()).toBeEnabled();
  fireEvent.click(save());
  await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
  expect(put.mock.calls[1][1]).toMatchObject({ name: original.name });
});

it.each(['after a timeout', 'during the fresh read'])(
  'keeps the original name when the user restores it %s',
  async (when) => {
    const { put, reads } = setup();
    put.mockRejectedValueOnce(Object.assign(new Error('Timeout'), { status: 504 }));
    fireEvent.change(name(), { target: { value: saved.name } });
    fireEvent.click(save());
    await waitFor(() => expect(check()).toBeEnabled());
    if (when === 'after a timeout') {
      fireEvent.change(name(), { target: { value: original.name } });
    }
    fireEvent.click(check());
    await waitFor(() => expect(reads).toHaveLength(1));
    if (when === 'during the fresh read') {
      fireEvent.change(name(), { target: { value: original.name } });
    }
    await act(async () => reads[0](saved));
    await waitFor(() => expect(save()).toBeEnabled());
    expect(name()).toHaveValue(original.name);
    expect(put).toHaveBeenCalledOnce();
    fireEvent.click(save());
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(put.mock.calls[1][1]).toMatchObject({ name: original.name });
  },
);

it('keeps a correction when a later read finally sees the timed-out rename', async () => {
  const { client, put, reads } = setup();
  put.mockRejectedValueOnce(Object.assign(new Error('Timeout'), { status: 504 }));
  fireEvent.change(name(), { target: { value: saved.name } });
  fireEvent.click(save());
  await waitFor(() => expect(check()).toBeEnabled());
  fireEvent.change(name(), { target: { value: original.name } });
  fireEvent.click(check());
  await act(async () => reads[0]({ ...original, notes: 'Updated elsewhere' }));
  await waitFor(() => expect(save()).toBeEnabled());
  expect(name()).toHaveValue(original.name);
  expect(notes()).toHaveValue('Updated elsewhere');
  await act(async () => { void client.invalidateQueries({ queryKey: key, exact: true }); });
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => reads[1]({ ...saved, notes: 'More changes' }));
  await waitFor(() => expect(save()).toBeEnabled());
  expect(notes()).toHaveValue('More changes');
  expect(name()).toHaveValue(original.name);
  expect(put).toHaveBeenCalledOnce();
});
