import { isServiceError } from "@/lib/api/service-error";
import { invalidatesOfflineCopy } from "@/lib/offline/review-proof";
import { ReviewedEditionStorageError } from "@/lib/offline/reviewed-edition";

export class OfflinePackStorageError extends Error {
  constructor() {
    super("Offline pack storage was not persisted.");
    this.name = "OfflinePackStorageError";
  }
}

export class OfflinePackReviewError extends Error {
  constructor() {
    super("This offline book must be checked again.");
    this.name = "OfflinePackReviewError";
  }
}

// Display only known, translated categories, never raw server data.
export function describeOfflinePackFailure(error: unknown) {
  const status = isServiceError(error) ? error.status : undefined;
  if (
    error instanceof OfflinePackStorageError ||
    error instanceof ReviewedEditionStorageError
  )
    return { messageKey: "errors.offlinePackStorage", retryable: true };
  if (status === 401)
    return { messageKey: "errors.authRequired", retryable: false };
  if (status === 403)
    return { messageKey: "errors.forbidden", retryable: false };
  if (status === 404)
    return { messageKey: "errors.notFound", retryable: false };
  if (error instanceof OfflinePackReviewError || invalidatesOfflineCopy(error))
    return { messageKey: "errors.offlinePackReview", retryable: false };
  if (status === 0) return { messageKey: "errors.network", retryable: true };
  return {
    messageKey: "errors.loadFailed",
    retryable:
      status !== undefined && ([408, 429].includes(status) || status >= 500),
  };
}
