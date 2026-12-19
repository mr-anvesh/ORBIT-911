import { DomainError } from '@orbit/contracts';
import type { CircuitBreakerStateName } from '@orbit/observability';

export const DEFAULT_FAILURE_THRESHOLD = 3;
export const DEFAULT_RESET_TIMEOUT_MS = 30_000;
export const DEFAULT_HALF_OPEN_MAX_ATTEMPTS = 1;

export interface CircuitBreakerOptions {
  readonly name: string;
  readonly failureThreshold?: number;
  readonly resetTimeoutMs?: number;
  readonly halfOpenMaxAttempts?: number;
  readonly nowMs?: () => number;
  readonly onStateChange?: (state: CircuitBreakerStateName, name: string) => void;
}

export class CircuitOpenError extends Error {
  public readonly breakerName: string;

  public constructor(breakerName: string) {
    super(`Circuit breaker "${breakerName}" is open`);
    this.name = 'CircuitOpenError';
    this.breakerName = breakerName;
  }
}

function assertPositiveInteger(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: `${fieldName} must be a positive integer`,
    });
  }
  return value;
}

/**
 * Pure typed circuit breaker implementing closed -> open -> half_open transitions.
 */
export class CircuitBreaker {
  public readonly name: string;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenMaxAttempts: number;
  private readonly nowMs: () => number;
  private readonly onStateChange:
    ((state: CircuitBreakerStateName, name: string) => void) | undefined;

  private state: CircuitBreakerStateName = 'closed';
  private consecutiveFailures = 0;
  private openedAtMs: number | undefined;
  private halfOpenInFlight = 0;

  public constructor(options: CircuitBreakerOptions) {
    const name = options.name.trim();
    if (name.length === 0) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'CircuitBreaker name must be non-empty',
      });
    }

    this.name = name;
    this.failureThreshold = assertPositiveInteger(
      options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD,
      'failureThreshold'
    );
    this.resetTimeoutMs = assertPositiveInteger(
      options.resetTimeoutMs ?? DEFAULT_RESET_TIMEOUT_MS,
      'resetTimeoutMs'
    );
    this.halfOpenMaxAttempts = assertPositiveInteger(
      options.halfOpenMaxAttempts ?? DEFAULT_HALF_OPEN_MAX_ATTEMPTS,
      'halfOpenMaxAttempts'
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onStateChange = options.onStateChange;
  }

  public getState(): CircuitBreakerStateName {
    this.refreshState();
    return this.state;
  }

  public canExecute(): boolean {
    this.refreshState();
    if (this.state === 'closed') {
      return true;
    }
    if (this.state === 'half_open') {
      return this.halfOpenInFlight < this.halfOpenMaxAttempts;
    }
    return false;
  }

  public tryAcquire(): boolean {
    this.refreshState();
    if (this.state === 'closed') {
      return true;
    }
    if (this.state === 'half_open' && this.halfOpenInFlight < this.halfOpenMaxAttempts) {
      this.halfOpenInFlight += 1;
      return true;
    }
    return false;
  }

  public recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAtMs = undefined;
    this.halfOpenInFlight = 0;
    this.transitionTo('closed');
  }

  public recordFailure(): void {
    this.refreshState();
    if (this.state === 'half_open') {
      this.halfOpenInFlight = 0;
      this.openedAtMs = this.nowMs();
      this.transitionTo('open');
      return;
    }

    if (this.state === 'closed') {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.openedAtMs = this.nowMs();
        this.transitionTo('open');
      }
    }
  }

  public async execute<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.tryAcquire()) {
      throw new CircuitOpenError(this.name);
    }

    try {
      const result = await operation();
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure();
      throw error;
    }
  }

  private refreshState(): void {
    if (
      this.state === 'open' &&
      this.openedAtMs !== undefined &&
      this.nowMs() - this.openedAtMs >= this.resetTimeoutMs
    ) {
      this.halfOpenInFlight = 0;
      this.transitionTo('half_open');
    }
  }

  private transitionTo(nextState: CircuitBreakerStateName): void {
    if (this.state === nextState) {
      return;
    }
    this.state = nextState;
    this.onStateChange?.(nextState, this.name);
  }
}
