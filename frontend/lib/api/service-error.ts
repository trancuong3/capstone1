export type ServiceErrorCode =
  | "AUTH_REQUIRED"
  | "FORBIDDEN"
  | "RESOURCE_NOT_FOUND"
  | "VALIDATION_ERROR"
  | "CONTENT_INACTIVE"
  | "OCR_REPROCESS_INVALID_STATE"
  | "INVALID_UPLOAD"
  | "SESSION_STATE_INVALID"
  | "SESSION_TOKEN_INVALID"
  | "SESSION_TOKEN_EXPIRED"
  | "PAGE_CONFIDENCE_LOW"
  | "PAGE_NOT_IN_SESSION_BOOK"
  | "NETWORK_ERROR"
  | "PAGE_NOT_VERIFIED"
  | "STT_UNAVAILABLE"
  | "STT_QUOTA_EXCEEDED"
  | "STT_AUTH_FAILED"
  | "STT_PERMISSION_DENIED"
  | "STT_TERMS_NOT_ACCEPTED"
  | "STT_CONCURRENCY_LIMITED"
  | "STT_TEMPORARILY_UNAVAILABLE"
  | "STT_TIMEOUT"
  | "STT_NETWORK_ERROR"
  | "STT_RATE_LIMITED"
  | "STT_INVALID_AUDIO"
  | "STT_PROVIDER_REJECTED"
  | "TTS_UNAVAILABLE"
  | "WEBSOCKET_PROTOCOL_ERROR";

export interface ServiceErrorOptions {
  code: ServiceErrorCode;
  message: string;
  status: number;
  request_id: string;
  retryable: boolean;
  provider_code?: string;
}

export class ServiceError extends Error {
  readonly code: ServiceErrorCode;
  readonly status: number;
  readonly request_id: string;
  readonly retryable: boolean;
  readonly provider_code?: string;

  constructor(options: ServiceErrorOptions) {
    super(options.message);
    this.name = "ServiceError";
    this.code = options.code;
    this.status = options.status;
    this.request_id = options.request_id;
    this.retryable = options.retryable;
    if (options.provider_code !== undefined) {
      this.provider_code = options.provider_code;
    }
  }
}

export function isServiceError(error: unknown): error is ServiceError {
  return error instanceof ServiceError;
}

// The browser can lose its session lookup during a network interruption or
// an account switch. No book endpoint has refused the original account here.
export class LocalSessionError extends ServiceError {}
