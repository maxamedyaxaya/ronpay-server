/**
 * Every refusal the API sends: `{ error: { code, message, details } }` (CLAUDE.md §2.2).
 * Codes are the same ones the apps already handle (lib/api/errors.ts).
 */
export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public details: Record<string, unknown> = {},
    public status = statusFor(code),
  ) {
    super(message);
  }
}

function statusFor(code: string): number {
  switch (code) {
    case 'UNAUTHENTICATED':
    case 'INVALID_CREDENTIALS':
    case 'TWO_FACTOR_REQUIRED':
      return 401;
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'RATE_LIMITED':
      return 429;
    case 'EMAIL_TAKEN':
    case 'DUPLICATE_REFERENCE':
    case 'ALREADY_CLAIMED':
    case 'IDEMPOTENCY_IN_PROGRESS':
    case 'CONFLICT':
      return 409;
    default:
      return 400;
  }
}
