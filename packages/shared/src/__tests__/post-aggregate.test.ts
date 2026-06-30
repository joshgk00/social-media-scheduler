import { describe, expect, it } from 'vitest';
import { planUpdate } from '../post/aggregate.js';
import { PostInvariantError, type PostInvariantErrorKind } from '../post/errors.js';
import type { PostState, UpdatePostPatchInput } from '../post/types.js';

const futureIso = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const pastIso = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

function currentPost(overrides: Partial<PostState> = {}): PostState {
  return {
    status: 'draft',
    postVersion: 1,
    scheduledAt: null,
    platform: 'twitter',
    ...overrides,
  };
}

function expectKind(
  current: PostState,
  input: UpdatePostPatchInput,
  kind: PostInvariantErrorKind,
): void {
  try {
    planUpdate(current, input, input.postVersion);
    expect.unreachable(`expected ${kind}`);
  } catch (err) {
    expect(err).toBeInstanceOf(PostInvariantError);
    expect((err as PostInvariantError).kind).toBe(kind);
  }
}

describe('planUpdate', () => {
  it('plans scalar post writes and leaves association fields out of the patch', () => {
    const scheduledAt = futureIso();

    const patch = planUpdate(
      currentPost(),
      {
        platform: 'twitter',
        text: 'updated',
        isThread: true,
        status: 'scheduled',
        scheduledAt,
        hasSpinnableText: true,
        autoDestructAfter: '1 day',
        notes: 'note',
        visibility: null,
        linkUrl: null,
        postVersion: 1,
      },
      1,
    );

    expect(patch).toMatchObject({
      bumpVersion: true,
      text: 'updated',
      isThread: true,
      status: 'scheduled',
      hasSpinnableText: true,
      autoDestructAfter: '1 day',
      notes: 'note',
      visibility: null,
      linkUrl: null,
    });
    expect(patch.scheduledAt).toEqual(new Date(scheduledAt));
    expect(patch).not.toHaveProperty('tagIds');
    expect(patch).not.toHaveProperty('mediaIds');
  });

  it('allows editing a scheduled post whose existing scheduledAt has drifted into the past', () => {
    const patch = planUpdate(
      currentPost({
        status: 'scheduled',
        scheduledAt: new Date(pastIso()),
      }),
      { text: 'typo fix', postVersion: 1 },
      1,
    );

    expect(patch).toMatchObject({ bumpVersion: true, text: 'typo fix' });
    expect(patch).not.toHaveProperty('scheduledAt');
  });

  it('allows a matching platform value', () => {
    expect(
      planUpdate(
        currentPost({ platform: 'linkedin' }),
        { platform: 'linkedin', text: 'same platform', postVersion: 1 },
        1,
      ),
    ).toMatchObject({ bumpVersion: true, text: 'same platform' });
  });

  it.each([
    [
      'platform_immutable',
      currentPost({ platform: 'linkedin' }),
      { platform: 'twitter', postVersion: 1 },
    ],
    [
      'not_editable',
      currentPost({ status: 'publishing' }),
      { text: 'too late', postVersion: 1 },
    ],
    [
      'version_mismatch',
      currentPost({ postVersion: 2 }),
      { text: 'stale', postVersion: 1 },
    ],
    [
      'invalid_transition',
      currentPost(),
      { status: 'failed', postVersion: 1 } as unknown as UpdatePostPatchInput,
    ],
    [
      'scheduled_at_required',
      currentPost({ status: 'scheduled', scheduledAt: null }),
      { text: 'still scheduled', postVersion: 1 },
    ],
    [
      'scheduled_at_must_be_future',
      currentPost(),
      { status: 'scheduled', scheduledAt: pastIso(), postVersion: 1 },
    ],
  ] satisfies Array<[PostInvariantErrorKind, PostState, UpdatePostPatchInput]>)(
    'throws %s',
    (kind, current, input) => {
      expectKind(current, input, kind);
    },
  );
});
