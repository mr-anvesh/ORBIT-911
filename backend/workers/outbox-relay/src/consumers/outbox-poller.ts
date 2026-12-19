import type { Logger } from '@orbit/observability';
import type { OutboxRelayCycleResult } from '../services/outbox-relay-service.js';
import type { OutboxRelayMetrics } from '../utils/metrics.js';

export interface OutboxPollerOptions {
  readonly pollIntervalMs: number;
  readonly runOnce: (abortSignal?: AbortSignal) => Promise<OutboxRelayCycleResult>;
  readonly logger: Logger;
  readonly metrics: OutboxRelayMetrics;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const onAbort = (): void => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Drives periodic outbox relay poll cycles with abort-aware sleep and clean start/stop lifecycle.
 */
export class OutboxPoller {
  private readonly pollIntervalMs: number;
  private readonly runOnceFn: (abortSignal?: AbortSignal) => Promise<OutboxRelayCycleResult>;
  private readonly logger: Logger;
  private readonly metrics: OutboxRelayMetrics;

  private abortController: AbortController | undefined;
  private activeLoop: Promise<void> | undefined;

  public constructor(options: OutboxPollerOptions) {
    this.pollIntervalMs = options.pollIntervalMs;
    this.runOnceFn = options.runOnce;
    this.logger = options.logger;
    this.metrics = options.metrics;
  }

  public get isRunning(): boolean {
    return this.activeLoop !== undefined;
  }

  public start(): Promise<void> {
    if (this.activeLoop !== undefined) {
      return this.activeLoop;
    }

    const controller = new AbortController();
    this.abortController = controller;

    const loop = (async () => {
      try {
        while (!controller.signal.aborted) {
          try {
            await this.runOnceFn(controller.signal);
          } catch (error) {
            if (!controller.signal.aborted) {
              this.metrics.pollErrorsTotal.inc();
              this.logger.error({ err: error }, 'Outbox relay poll cycle failed');
            }
          }

          if (!controller.signal.aborted) {
            await sleepWithAbort(this.pollIntervalMs, controller.signal);
          }
        }
      } finally {
        if (this.abortController === controller) {
          this.abortController = undefined;
          this.activeLoop = undefined;
        }
      }
    })();

    this.activeLoop = loop;
    return loop;
  }

  public async stop(): Promise<void> {
    const loop = this.activeLoop;
    if (this.abortController !== undefined) {
      this.abortController.abort();
    }
    if (loop !== undefined) {
      await loop;
    }
  }
}
