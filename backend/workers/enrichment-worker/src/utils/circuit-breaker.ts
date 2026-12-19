export type CircuitBreakerState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  readonly name: string;
  readonly failureThreshold?: number;
  readonly resetTimeoutMs?: number;
  readonly halfOpenSuccessThreshold?: number;
  readonly now?: () => number;
  readonly onStateChange?: (state: CircuitBreakerState, name: string) => void;
}

export class CircuitBreakerOpenError extends Error {
  public readonly breakerName: string;

  public constructor(breakerName: string) {
    super(`Circuit breaker "${breakerName}" is open`);
    this.name = 'CircuitBreakerOpenError';
    this.breakerName = breakerName;
  }
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_RESET_TIMEOUT_MS = 30_000;
const DEFAULT_HALF_OPEN_SUCCESS_THRESHOLD = 1;

/**
 * Pure typed circuit breaker implementing closed -> open -> half_open state transitions.
 */
export class CircuitBreaker {
  public readonly name: string;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenSuccessThreshold: number;
  private readonly now: () => number;
  private readonly onStateChange: ((state: CircuitBreakerState, name: string) => void) | undefined;

  private state: CircuitBreakerState = 'closed';
  private consecutiveFailures = 0;
  private consecutiveHalfOpenSuccesses = 0;
  private openedAtMs: number | undefined;
  private halfOpenProbeInFlight = false;

  public constructor(options: CircuitBreakerOptions) {
    const failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    const resetTimeoutMs = options.resetTimeoutMs ?? DEFAULT_RESET_TIMEOUT_MS;
    const halfOpenSuccessThreshold =
      options.halfOpenSuccessThreshold ?? DEFAULT_HALF_OPEN_SUCCESS_THRESHOLD;

    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
      throw new RangeError('failureThreshold must be a positive integer');
    }
    if (!Number.isFinite(resetTimeoutMs) || resetTimeoutMs < 0) {
      throw new RangeError('resetTimeoutMs must be a non-negative finite number');
    }
    if (!Number.isInteger(halfOpenSuccessThreshold) || halfOpenSuccessThreshold < 1) {
      throw new RangeError('halfOpenSuccessThreshold must be a positive integer');
    }

    this.name = options.name;
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.halfOpenSuccessThreshold = halfOpenSuccessThreshold;
    this.now = options.now ?? (() => Date.now());
    this.onStateChange = options.onStateChange;
    this.onStateChange?.(this.state, this.name);
  }

  public getState(): CircuitBreakerState {
    if (this.state === 'open' && this.canAttemptReset()) {
      this.transitionTo('half_open');
    }
    return this.state;
  }

  public async execute<T>(operation: () => Promise<T>): Promise<T> {
    const currentState = this.getState();

    if (currentState === 'open') {
      throw new CircuitBreakerOpenError(this.name);
    }

    if (currentState === 'half_open') {
      if (this.halfOpenProbeInFlight) {
        throw new CircuitBreakerOpenError(this.name);
      }
      this.halfOpenProbeInFlight = true;
    }

    try {
      const result = await operation();
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure();
      throw error;
    } finally {
      if (currentState === 'half_open') {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  public reset(): void {
    this.consecutiveFailures = 0;
    this.consecutiveHalfOpenSuccesses = 0;
    this.openedAtMs = undefined;
    this.halfOpenProbeInFlight = false;
    this.transitionTo('closed');
  }

  private canAttemptReset(): boolean {
    if (this.openedAtMs === undefined) {
      return false;
    }
    return this.now() - this.openedAtMs >= this.resetTimeoutMs;
  }

  private recordSuccess(): void {
    if (this.state === 'half_open') {
      this.consecutiveHalfOpenSuccesses += 1;
      if (this.consecutiveHalfOpenSuccesses >= this.halfOpenSuccessThreshold) {
        this.consecutiveFailures = 0;
        this.consecutiveHalfOpenSuccesses = 0;
        this.openedAtMs = undefined;
        this.transitionTo('closed');
      }
      return;
    }

    this.consecutiveFailures = 0;
  }

  private recordFailure(): void {
    if (this.state === 'half_open') {
      this.consecutiveHalfOpenSuccesses = 0;
      this.openedAtMs = this.now();
      this.transitionTo('open');
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openedAtMs = this.now();
      this.transitionTo('open');
    }
  }

  private transitionTo(nextState: CircuitBreakerState): void {
    if (this.state === nextState) {
      return;
    }
    this.state = nextState;
    this.onStateChange?.(nextState, this.name);
  }
}
