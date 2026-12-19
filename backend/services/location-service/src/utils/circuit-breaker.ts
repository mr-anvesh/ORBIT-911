export type CircuitBreakerState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly nowMs?: () => number;
}

export class CircuitBreakerOpenError extends Error {
  public readonly retryAfterMs: number;

  public constructor(retryAfterMs: number) {
    super(`Circuit breaker is open; retry after ${retryAfterMs}ms`);
    this.name = 'CircuitBreakerOpenError';
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Typed circuit breaker implementing closed -> open -> half_open transitions.
 * Allows a single probe request when the cooldown window elapses.
 */
export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly nowMs: () => number;

  private state: CircuitBreakerState = 'closed';
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;
  private probeInFlight = false;

  public constructor(options: CircuitBreakerOptions) {
    if (!Number.isInteger(options.failureThreshold) || options.failureThreshold < 1) {
      throw new RangeError('failureThreshold must be a positive integer');
    }
    if (!Number.isFinite(options.cooldownMs) || options.cooldownMs < 0) {
      throw new RangeError('cooldownMs must be a non-negative finite number');
    }

    this.failureThreshold = options.failureThreshold;
    this.cooldownMs = options.cooldownMs;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  public getState(): CircuitBreakerState {
    if (this.state === 'open' && this.openedAtMs !== null) {
      if (this.nowMs() - this.openedAtMs >= this.cooldownMs) {
        this.state = 'half_open';
      }
    }
    return this.state;
  }

  public getFailureCount(): number {
    return this.consecutiveFailures;
  }

  public reset(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.probeInFlight = false;
  }

  public async execute<T>(operation: () => Promise<T>): Promise<T> {
    const currentState = this.getState();

    if (currentState === 'open') {
      const elapsed = this.openedAtMs !== null ? this.nowMs() - this.openedAtMs : 0;
      const retryAfterMs = Math.max(0, this.cooldownMs - elapsed);
      throw new CircuitBreakerOpenError(retryAfterMs);
    }

    if (currentState === 'half_open') {
      if (this.probeInFlight) {
        throw new CircuitBreakerOpenError(0);
      }
      this.probeInFlight = true;
    }

    try {
      const result = await operation();
      this.reset();
      return result;
    } catch (error) {
      this.recordFailure(currentState);
      throw error;
    }
  }

  private recordFailure(stateAtStart: CircuitBreakerState): void {
    this.consecutiveFailures += 1;
    this.probeInFlight = false;

    if (stateAtStart === 'half_open' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open';
      this.openedAtMs = this.nowMs();
    }
  }
}
