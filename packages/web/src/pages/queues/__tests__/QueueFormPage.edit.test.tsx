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
      <MemoryRouter initialEntries={['/queues/queue-1/edit']}>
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
  }));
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
