import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useLocation } from 'react-router';
import { useMutationState, useQueryClient, type MutationFilters } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { AlertCircle, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import {
  isUnconfirmedSave,
  useQueue,
  useCreateQueue,
  useUpdateQueue,
  type QueueConfig,
  type QueueUpdate,
} from '../../hooks/use-queues';
import { useProfiles } from '../../hooks/use-profiles';
import { ScheduleBuilder, type QueueFormValues } from '../../components/queues/ScheduleBuilder';
import { hourToTime, inferScheduleMode, timeToHour } from '../../lib/queue-schedule';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { NativeSelect } from '../../components/ui/native-select';
import { PageHeader } from '../../components/ui/page-header';
import { Textarea } from '../../components/ui/textarea';
import { Skeleton } from '../../components/ui/skeleton';
import { Alert, AlertDescription, AlertTitle } from '../../components/ui/alert';
import {
  Form,
  FormField,
  FormItem,
  FormLabel,
  FormControl,
  FormMessage,
} from '../../components/ui/form';

const WHOLE_HOUR_TIME_PATTERN = /^\d{2}:00$/;
const WHOLE_HOUR_TIME_MESSAGE = 'Use whole-hour publish times.';

const wholeHourTimesSchema = z
  .array(z.string())
  .refine(
    (times) => times.every((time) => WHOLE_HOUR_TIME_PATTERN.test(time)),
    WHOLE_HOUR_TIME_MESSAGE,
  );

const queueFormSchema = z.object({
  name: z.string().min(1, 'Queue name is required.').max(255),
  profileId: z.string().min(1, 'Select a social profile.'),
  scheduleMode: z.enum(['specific', 'fixed', 'variable']),
  specificTimes: wholeHourTimesSchema,
  intervalType: z.enum(['fixed', 'variable']),
  intervalValue: z.coerce.number().int().min(1, 'Interval must be at least 1.').max(999),
  intervalUnit: z.enum(['minutes', 'hours', 'days', 'weeks', 'months', 'years']),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1, 'Select at least one day of the week.'),
  hourSlots: z.array(z.number().int().min(0).max(23)),
  startDate: z.string().optional(),
  seasonalStart: z.string().regex(/^\d{2}-\d{2}$/, 'Must be MM-DD format').optional().or(z.literal('')),
  seasonalEnd: z.string().regex(/^\d{2}-\d{2}$/, 'Must be MM-DD format').optional().or(z.literal('')),
  seasonalRepeat: z.boolean(),
  isRecycling: z.boolean(),
  notes: z.string().max(10000).optional(),
}).superRefine((value, ctx) => {
  if (value.scheduleMode === 'specific' && value.specificTimes.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['specificTimes'],
      message: 'Add at least one publish time.',
    });
  }

  if (value.scheduleMode !== 'specific' && value.hourSlots.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['hourSlots'],
      message: 'Select at least one hour window.',
    });
  }
});

const DEFAULT_VALUES: QueueFormValues = {
  name: '',
  profileId: '',
  scheduleMode: 'specific',
  specificTimes: ['08:00', '12:00', '15:00'],
  intervalType: 'fixed',
  intervalValue: 1,
  intervalUnit: 'hours',
  daysOfWeek: [1, 2, 3, 4, 5],
  hourSlots: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
  startDate: undefined,
  seasonalStart: undefined,
  seasonalEnd: undefined,
  seasonalRepeat: false,
  isRecycling: false,
  notes: undefined,
};

type ApiValidationIssue = {
  path?: Array<string | number>;
  message?: string;
};

type ApiError = Error & {
  body?: {
    error?: unknown;
    details?: unknown;
  };
};

const FIELD_LABELS: Record<string, string> = {
  name: 'Queue name',
  profileId: 'Social profile',
  scheduleMode: 'Schedule mode',
  specificTimes: 'Publish times',
  intervalType: 'Interval type',
  intervalValue: 'Interval',
  intervalUnit: 'Interval unit',
  daysOfWeek: 'Days of week',
  hourSlots: 'Hour windows',
  startDate: 'Start date',
  seasonalStart: 'Seasonal start',
  seasonalEnd: 'Seasonal end',
  seasonalRepeat: 'Seasonal repeat',
  isRecycling: 'Recycle posts',
  notes: 'Internal notes',
};

function readQueueProfileId(queue: { profileId?: string } | null | undefined): string {
  return queue?.profileId ?? '';
}

function queueValues(queue: QueueConfig): QueueFormValues {
  return {
    name: queue.name,
    profileId: readQueueProfileId(queue),
    scheduleMode: inferScheduleMode(queue),
    specificTimes: queue.hourSlots.map(hourToTime),
    intervalType: queue.intervalType as 'fixed' | 'variable',
    intervalValue: queue.intervalValue,
    intervalUnit: queue.intervalUnit as QueueFormValues['intervalUnit'],
    daysOfWeek: queue.daysOfWeek,
    hourSlots: queue.hourSlots,
    startDate: queue.startDate ?? '',
    seasonalStart: queue.seasonalStart ?? undefined,
    seasonalEnd: queue.seasonalEnd ?? undefined,
    seasonalRepeat: queue.seasonalRepeat,
    isRecycling: queue.isRecycling,
    notes: queue.notes ?? '',
  };
}

function checkedSaveMessage(queue: QueueConfig, draft?: Partial<QueueFormValues>) {
  const saved = queueValues(queue);
  const fields = Object.keys(draft ?? {}) as (keyof QueueFormValues)[];
  if (!fields.length) return 'The form shows the latest settings and keeps any new edits.';
  const differences = fields
    .filter((field) => JSON.stringify(saved[field]) !== JSON.stringify(draft?.[field]))
    .map((field) => FIELD_LABELS[field]);
  return differences.length
    ? `Saved values differ for ${differences.join(', ')}. The form keeps your edits.`
    : 'The saved values match the edits you sent. The form keeps any newer edits.';
}

function changedFields(before: Partial<QueueFormValues>, after: QueueFormValues) {
  const fields = Object.keys(before) as (keyof QueueFormValues)[];
  return fields.filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
}

function isApiValidationIssue(value: unknown): value is ApiValidationIssue {
  return value !== null && typeof value === 'object';
}

export function formatQueueSaveError(error: unknown): string {
  const apiError = error as ApiError;
  const details = apiError.body?.details;

  if (Array.isArray(details) && details.length > 0) {
    return details
      .filter(isApiValidationIssue)
      .slice(0, 3)
      .map((issue) => {
        const fieldName = issue.path?.[0];
        const label =
          typeof fieldName === 'string'
            ? FIELD_LABELS[fieldName] ?? fieldName
            : 'Queue settings';
        return `${label}: ${issue.message ?? 'Invalid value'}`;
      })
      .join(' ');
  }

  if (error instanceof Error && error.message) return error.message;
  return "Couldn't save queue. Try again.";
}

export default function QueueFormPage() {
  const { id } = useParams<{ id: string }>();
  return <QueueForm key={id} id={id} />;
}

function QueueForm({ id }: { id?: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const isEditing = !!id;

  const queryClient = useQueryClient();
  const queue = useQueue(id ?? '');
  const existingQueue = queue.data;
  const [loadedQueue, setLoadedQueue] = useState<typeof existingQueue>();
  // The previous editor can unmount while its save is still in flight.
  const updates: MutationFilters = {
    mutationKey: ['queues', 'update'],
    predicate: ({ state }) => (state.variables as { id: string } | undefined)?.id === id,
  };
  const saves = useMutationState({ filters: updates });
  const updating = saves.some(({ status }) => status === 'pending');
  const lastSave = saves.at(-1);
  const failedSave = lastSave && isUnconfirmedSave(lastSave.error)
    ? lastSave.variables as QueueUpdate
    : undefined;
  const submittedValues = useRef<QueueFormValues | null>(null);
  const [retainedSave, setRetainedSave] = useState<QueueUpdate>();
  useEffect(() => {
    // The previous editor's mutation can expire while this one waits for a fresh read.
    if (lastSave) setRetainedSave(failedSave);
  }, [lastSave, failedSave]);
  const unconfirmed = lastSave ? failedSave : retainedSave;
  const draft = unconfirmed?.draft;
  const needsCheck = isEditing && queryClient.getQueryState(['queues', id])?.isInvalidated;
  const ready = !updating && !needsCheck && queue.isSuccess && queue.fetchStatus === 'idle';
  const waitingForQueue = isEditing && (!ready || loadedQueue !== existingQueue);
  const { data: profiles } = useProfiles();
  const createQueueMutation = useCreateQueue();
  const updateQueueMutation = useUpdateQueue();
  const [saveError, setSaveError] = useState<string | null>(null);

  const copiedConfig = (location.state as { copiedConfig?: QueueConfig } | null)?.copiedConfig;

  const form = useForm<QueueFormValues>({
    resolver: zodResolver(queueFormSchema),
    defaultValues: DEFAULT_VALUES,
  });

  useEffect(() => {
    if (isEditing && ready && existingQueue && existingQueue !== loadedQueue) {
      // Returning to the old default does not count as dirty. Compare at read
      // time because the user can keep editing after a timeout or during a retry.
      const current = form.getValues();
      // A late write can appear on a later read. Only the fields the user
      // originally edited need protection then. Other fields can still refresh.
      const submitted = submittedValues.current ?? (loadedQueue ? draft : undefined);
      const newerEdits = submitted ? changedFields(submitted, current) : [];
      form.reset(queueValues(existingQueue), { keepDirtyValues: true });
      for (const field of newerEdits) {
        form.setValue(field, current[field], { shouldDirty: true });
      }
      submittedValues.current = null;
      // On re-entry recover only fields the user edited, never the old queue snapshot.
      if (!loadedQueue && draft) {
        for (const field of Object.keys(draft) as (keyof QueueFormValues)[]) {
          form.setValue(field, draft[field], { shouldDirty: true });
        }
      }
      setLoadedQueue(existingQueue);
    }
  }, [draft, existingQueue, form, isEditing, loadedQueue, ready]);

  useEffect(() => {
    if (!isEditing && copiedConfig) {
      form.reset({
        ...DEFAULT_VALUES,
        name: copiedConfig.name,
        profileId: copiedConfig.profileId,
        scheduleMode: inferScheduleMode(copiedConfig),
        specificTimes: copiedConfig.hourSlots.map(hourToTime),
        intervalType: copiedConfig.intervalType as 'fixed' | 'variable',
        intervalValue: copiedConfig.intervalValue,
        intervalUnit: copiedConfig.intervalUnit as QueueFormValues['intervalUnit'],
        daysOfWeek: copiedConfig.daysOfWeek,
        hourSlots: copiedConfig.hourSlots,
        startDate: copiedConfig.startDate ?? undefined,
        seasonalStart: copiedConfig.seasonalStart ?? undefined,
        seasonalEnd: copiedConfig.seasonalEnd ?? undefined,
        seasonalRepeat: copiedConfig.seasonalRepeat,
        isRecycling: copiedConfig.isRecycling,
        notes: copiedConfig.notes ?? undefined,
      });
    }
  }, [copiedConfig, isEditing]); // eslint-disable-line react-hooks/exhaustive-deps -- form.reset is stable

  const isSaving = createQueueMutation.isPending || updateQueueMutation.isPending;

  function onSubmit(values: QueueFormValues) {
    if (id) {
      // A refresh can start or finish while the form validates, before React renders.
      const detail = queryClient.getQueryState(['queues', id]);
      if (
        waitingForQueue ||
        queryClient.isMutating(updates) > 0 ||
        detail?.fetchStatus !== 'idle' ||
        detail.isInvalidated ||
        detail.data !== loadedQueue
      ) return;
    }
    setSaveError(null);
    if (
      values.scheduleMode === 'specific' &&
      values.specificTimes.some((time) => !WHOLE_HOUR_TIME_PATTERN.test(time))
    ) {
      form.setError('specificTimes', {
        type: 'manual',
        message: WHOLE_HOUR_TIME_MESSAGE,
      });
      return;
    }

    const hourSlots = values.scheduleMode === 'specific'
      ? [...new Set(values.specificTimes.map(timeToHour))].sort((a, b) => a - b)
      : values.hourSlots;
    const payload = {
      name: values.name,
      profileId: values.profileId || readQueueProfileId(existingQueue),
      scheduleMode: values.scheduleMode,
      intervalType: values.scheduleMode === 'variable' ? 'variable' as const : 'fixed' as const,
      intervalValue: values.scheduleMode === 'specific' ? 1 : values.intervalValue,
      intervalUnit: values.scheduleMode === 'specific' ? 'hours' as const : values.intervalUnit,
      daysOfWeek: values.daysOfWeek,
      hourSlots,
      startDate: values.startDate || undefined,
      seasonalStart: values.seasonalStart || undefined,
      seasonalEnd: values.seasonalEnd || undefined,
      seasonalRepeat: values.seasonalRepeat,
      isRecycling: values.isRecycling,
      notes: values.notes || undefined,
    };

    if (isEditing && id) {
      const submitted = structuredClone(form.getValues());
      submittedValues.current = submitted;
      updateQueueMutation.mutate(
        { id, input: payload, draft: form.getValues(undefined, { dirtyFields: true }) },
        {
          onSuccess: () => {
            setSaveError(null);
            if (changedFields(submitted, form.getValues()).length) {
              toast.success('Queue updated. Your newer edits are still unsaved.');
              return;
            }
            toast.success('Queue updated.');
            navigate(`/queues/${id}`);
          },
          onError: (error) => {
            if (isUnconfirmedSave(error)) return;
            submittedValues.current = null;
            setSaveError(formatQueueSaveError(error));
          },
        },
      );
    } else {
      createQueueMutation.mutate(payload, {
        onSuccess: (createdQueue) => {
          setSaveError(null);
          toast.success('Queue created.');
          navigate(`/queues/${createdQueue.id}`);
        },
        onError: (error) => {
          setSaveError(formatQueueSaveError(error));
        },
      });
    }
  }

  function cancelEdit() {
    if (isEditing) {
      // Otherwise a later visit could restore a discarded edit over the saved settings.
      const cache = queryClient.getMutationCache();
      for (const attempt of cache.findAll({ ...updates, status: 'error' })) {
        if (isUnconfirmedSave(attempt.state.error)) cache.remove(attempt);
      }
    }
    navigate(-1);
  }

  const loadProblem = isEditing && (queue.isPaused || (queue.isError && !queue.isFetching)) ? (
    <Alert variant={queue.isPaused ? 'default' : 'destructive'}>
      <AlertTitle>{queue.isPaused ? 'You’re offline' : 'Could not load the queue'}</AlertTitle>
      <AlertDescription>
        {queue.isPaused
          ? 'Reconnect to load the latest queue settings.'
          : 'Retry to load the latest settings before saving.'}
      </AlertDescription>
      <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void queue.refetch()}>
        Retry
      </Button>
    </Alert>
  ) : null;

  const recovery = loadProblem ?? (unconfirmed ? (
    <Alert>
      <AlertTitle>We couldn’t confirm the save</AlertTitle>
      <AlertDescription>
        {needsCheck || !existingQueue
          ? 'The save may still finish. Check the saved settings before saving again.'
          : checkedSaveMessage(existingQueue, draft)}
      </AlertDescription>
      <Button type="button" variant="outline" size="sm" className="mt-3"
        disabled={queue.isFetching} onClick={() => void queue.refetch()}>
        Check saved settings
      </Button>
    </Alert>
  ) : null);

  if (isEditing && !loadedQueue) {
    if (recovery) return <main className="p-6 lg:p-8">{recovery}</main>;
    return (
      <main className="p-6 lg:p-8 space-y-6">
        <p role="status" className="sr-only">Loading queue…</p>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-10 w-full" />
      </main>
    );
  }

  return (
    <main className="px-4 py-6 sm:px-6 lg:px-8">
      <PageHeader
        breadcrumb={isEditing ? `Queues / ${existingQueue?.name ?? 'Edit'}` : 'Queues / New'}
        title={isEditing ? `Edit ${existingQueue?.name ?? 'queue'}` : 'New queue'}
        subtitle="Set a recurring schedule. Posts in this queue auto-publish on the cadence you choose."
        actions={
          <>
            <Button type="button" variant="ghost" disabled={updating} onClick={cancelEdit}>
              Cancel
            </Button>
            <Button type="submit" form="queue-form" disabled={isSaving || waitingForQueue}>
              {isSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {isEditing ? 'Save Queue' : 'Create Queue'}
            </Button>
          </>
        }
      />

      {recovery}
      {isEditing && queue.isFetching && <p role="status">Refreshing queue settings…</p>}
      <Form {...form}>
        <form id="queue-form" onSubmit={form.handleSubmit(onSubmit)} className="space-y-5" noValidate>
          <Card title="Basics" padded>
            <div className="grid gap-4 lg:grid-cols-2">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Queue name</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="e.g., Daily tips, Weekly promos"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="profileId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Social profile</FormLabel>
                    <FormControl>
                      <NativeSelect
                        aria-label="Select a profile"
                        value={field.value || readQueueProfileId(existingQueue)}
                        onChange={(event) => field.onChange(event.target.value)}
                      >
                        <option value="">Select a profile</option>
                        {profiles?.map((profile) => (
                          <option key={profile.id} value={profile.id}>
                            {profile.displayName} (@{profile.handle})
                          </option>
                        ))}
                      </NativeSelect>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </Card>

          <ScheduleBuilder control={form.control} watch={form.watch} />

          <Card title="Internal notes" padded>
            <FormField
              control={form.control}
              name="notes"
              render={({ field }) => (
                <FormItem>
                  <FormControl>
                    <Textarea
                      placeholder="Optional notes about this queue (not published)"
                      rows={3}
                      {...field}
                      value={field.value ?? ''}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </Card>

          {saveError && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" aria-hidden="true" />
              <AlertTitle>Queue was not saved</AlertTitle>
              <AlertDescription>{saveError}</AlertDescription>
            </Alert>
          )}

        </form>
      </Form>
    </main>
  );
}
