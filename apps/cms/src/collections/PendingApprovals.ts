import { APIError } from 'payload';
import type { CollectionBeforeChangeHook, CollectionConfig } from 'payload';
import { isAdmin, isEditorOrAdmin, isInternalOrAdmin } from '@/lib/auth/access';

export const APPROVAL_STATUSES = ['pending_review', 'approved', 'rejected'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

const PROTECTED_FIELDS = ['proposedChanges', 'targetCollection', 'targetDocId', 'aiBatchId'] as const;

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export const pendingApprovalsBeforeChangeHook: CollectionBeforeChangeHook = ({ data, operation, originalDoc, req }) => {
  const next: Record<string, unknown> = { ...data };

  if (operation === 'create') {
    if (next.status !== undefined && next.status !== 'pending_review') {
      throw new APIError('Pending approvals must be created as pending_review.', 400, undefined, true);
    }
    next.status = 'pending_review';
    delete next.reviewedBy;
    delete next.reviewedAt;
    return next;
  }

  const current = originalDoc?.status as ApprovalStatus | undefined;
  if (current === 'approved' || current === 'rejected') {
    throw new APIError('This approval is already reviewed and cannot be changed.', 409, undefined, true);
  }

  for (const key of PROTECTED_FIELDS) {
    if (key in next && !sameValue(next[key], originalDoc?.[key])) {
      throw new APIError(`"${key}" cannot be changed during review.`, 400, undefined, true);
    }
  }

  // Reviewer provenance is never client-controlled.
  delete next.reviewedBy;
  delete next.reviewedAt;

  const target = next.status;
  if (target !== undefined && target !== current) {
    if (target !== 'approved' && target !== 'rejected') {
      throw new APIError('Invalid status transition.', 400, undefined, true);
    }
    const user = req?.user as { id?: string | number } | null | undefined;
    if (!isEditorOrAdmin({ req }) || user?.id === undefined || user?.id === null) {
      throw new APIError('Only an editor or superadmin can review approvals.', 403, undefined, true);
    }
    next.reviewedBy = user.id;
    next.reviewedAt = new Date().toISOString();
  }
  return next;
};

export const PendingApprovals: CollectionConfig = {
  slug: 'pending-approvals',
  timestamps: true,
  admin: { useAsTitle: 'title', defaultColumns: ['title', 'status', 'targetCollection', 'createdAt'] },
  access: {
    read: isEditorOrAdmin,
    create: isInternalOrAdmin,
    update: isEditorOrAdmin,
    delete: isAdmin,
  },
  hooks: { beforeChange: [pendingApprovalsBeforeChangeHook] },
  fields: [
    { name: 'title', type: 'text' },
    {
      name: 'status',
      type: 'select',
      required: true,
      defaultValue: 'pending_review',
      index: true,
      options: [...APPROVAL_STATUSES],
    },
    { name: 'proposedChanges', type: 'json', required: true },
    { name: 'targetCollection', type: 'text', required: true },
    { name: 'targetDocId', type: 'text' },
    { name: 'aiBatchId', type: 'text', index: true },
    { name: 'reviewedBy', type: 'relationship', relationTo: 'users' },
    { name: 'reviewedAt', type: 'date' },
    { name: 'reviewNotes', type: 'textarea' },
  ],
};
