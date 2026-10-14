// A DomainError is a rule the system refuses to break. Its message is plain Arabic
// shown as-is to the user and returned as-is to the AI.
export class DomainError extends Error {
  status: number;
  details?: Record<string, unknown>;
  constructor(message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function fail(msg: string, status = 400, details?: Record<string, unknown>): never {
  throw new DomainError(msg, status, details);
}
