export {
  MAX_DUPLICATE_SLUG_LENGTH,
  MAX_DUPLICATE_RETRY_ATTEMPTS,
  buildCopySlugCandidate,
  isUniqueSlugConstraintError,
  ensureUniqueDuplicateSlug,
  forceDuplicateDraftBeforeOperation,
  duplicateWithUniqueSlugRetry,
} from '@/hooks/duplicateSlug';
export type { DuplicateWithUniqueSlugRetryArgs } from '@/hooks/duplicateSlug';
