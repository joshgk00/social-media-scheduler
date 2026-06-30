import type { PostStatus } from '../constants/post-states.js';

export type PostPlatform = 'twitter' | 'linkedin' | 'facebook';

export interface PostState {
  status: PostStatus;
  postVersion: number;
  scheduledAt: Date | null;
  platform: PostPlatform;
}

export interface UpdatePostPatchInput {
  platform?: PostPlatform;
  text?: string;
  isThread?: boolean;
  status?: 'draft' | 'scheduled';
  scheduledAt?: string | null;
  hasSpinnableText?: boolean;
  autoDestructAfter?: string | null;
  notes?: string | null;
  visibility?: 'PUBLIC' | 'CONNECTIONS' | null;
  linkUrl?: string | null;
  postVersion: number;
}

export type PostPatch = {
  bumpVersion: boolean;
} & Pick<
  Partial<UpdatePostPatchInput>,
  | 'text'
  | 'isThread'
  | 'status'
  | 'hasSpinnableText'
  | 'autoDestructAfter'
  | 'notes'
  | 'visibility'
  | 'linkUrl'
> & {
  scheduledAt?: Date | null;
};

export type TransitionDecision =
  | { kind: 'transition'; from: PostStatus; to: PostStatus }
  | { kind: 'noop'; status: PostStatus };

export interface PreflightState {
  mediaReady: boolean;
  tokenHealthy: boolean;
  budgetExhausted: boolean;
  rateLimitExhausted: boolean;
}
