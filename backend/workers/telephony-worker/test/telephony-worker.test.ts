import { randomUUID } from 'node:crypto';
import type { DeleteMessageCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import {
  canTransitionDispatchAttempt,
  DISPATCH_ATTEMPT_STATUSES,
  DomainError,
} from '@orbit/contracts';
import type { PrismaClient } from '@orbit/db';
import type { SqsConsumerClient } from '@orbit/messaging';
import { createLogger } from '@orbit/observability';
import { describe, expect, it, vi } from 'vitest';
import {
  buildDispatchTwiml,
  CircuitBreaker,
  createTelephonyWorker,
  escapeXml,
  InMemoryTelephonyRepository,
  loadTelephonyWorkerConfig,
  PrismaTelephonyRepository,
  type DispatchAttemptRequestedEventV1,
  type DispatchAttemptRecord,
  type FetchFn,
  type TelephonyWorkerConfig,
} from '../src/app.js';

function createSilentLogger() {
  return createLogger({ service: 'telephony-worker-test', level: 'silent' });
}

function createBaseConfig(overrides: Partial<TelephonyWorkerConfig> = {}): TelephonyWorkerConfig {
  return {
    nodeEnv: 'test',
    demoMode: false,
    vapiApiKey: 'vapi-test-key',
    vapiPhoneNumberId: 'vapi-phone-123',
    vapiAssistantId: undefined,
    twilioAccountSid: 'AC1234567890',
    twilioAuthToken: 'twilio-test-token',
    twilioPhoneNumber: '+15550001111',
    sqsRegion: 'us-east-1',
    sqsEndpoint: 'http://localhost:9324',
    sqsBaseQueueUrl: 'http://localhost:9324/000000000000',
    databaseUrl: undefined,
    ...overrides,
  };
}

function createDispatchEvent(overrides: Partial<DispatchAttemptRequestedEventV1['payload']> = {}): {
  readonly event: DispatchAttemptRequestedEventV1;
  readonly attempt: DispatchAttemptRecord;
} {
  const incidentId = overrides.incidentId ?? randomUUID();
  const assignmentId = overrides.assignmentId ?? randomUUID();
  const attemptId = overrides.attemptId ?? randomUUID();
  const responderId = overrides.responderId ?? randomUUID();
  const idempotencyKey = overrides.idempotencyKey ?? `dispatch-${attemptId}`;
  const deadlineAtIso = overrides.deadlineAt ?? new Date(Date.now() + 60_000).toISOString();
  const targetPhone = overrides.targetPhone ?? '+15551234567';

  const event: DispatchAttemptRequestedEventV1 = {
    eventId: randomUUID(),
    schemaVersion: 1,
    occurredAt: new Date().toISOString(),
    correlationId: `corr-${randomUUID()}`,
    jurisdictionId: randomUUID(),
    eventType: 'dispatch.attempt_requested',
    payload: {
      incidentId,
      assignmentId,
      attemptId,
      responderId,
      unitId: overrides.unitId ?? 'ENG-01',
      serviceType: overrides.serviceType ?? 'fire',
      targetPhone,
      idempotencyKey,
      deadlineAt: deadlineAtIso,
    },
  };

  const attempt: DispatchAttemptRecord = {
    id: attemptId,
    assignmentId,
    provider: 'vapi',
    providerCallId: null,
    targetPhone,
    idempotencyKey,
    status: 'pending',
    deadlineAt: new Date(deadlineAtIso),
    errorMessage: null,
    updatedAt: new Date(),
  };

  return { event, attempt };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('loadTelephonyWorkerConfig', () => {
  it('defaults DEMO_MODE to false outside production', () => {
    const config = loadTelephonyWorkerConfig({ NODE_ENV: 'development' });
    expect(config.nodeEnv).toBe('development');
    expect(config.demoMode).toBe(false);
    expect(config.sqsRegion).toBe('us-east-1');
  });

  it('rejects DEMO_MODE=true when NODE_ENV=production', () => {
    expect(() =>
      loadTelephonyWorkerConfig({
        NODE_ENV: 'production',
        DEMO_MODE: 'true',
      })
    ).toThrow(/DEMO_MODE cannot be enabled when NODE_ENV is production/i);
  });

  it('allows DEMO_MODE=false in production', () => {
    const config = loadTelephonyWorkerConfig({
      NODE_ENV: 'production',
      DEMO_MODE: 'false',
    });
    expect(config.nodeEnv).toBe('production');
    expect(config.demoMode).toBe(false);
  });

  it('allows DEMO_MODE=true in development and test', () => {
    expect(loadTelephonyWorkerConfig({ NODE_ENV: 'development', DEMO_MODE: 'true' }).demoMode).toBe(
      true
    );
    expect(loadTelephonyWorkerConfig({ NODE_ENV: 'test', DEMO_MODE: 'true' }).demoMode).toBe(true);
  });
});

describe('XML escaping and TwiML builder', () => {
  it('escapes all XML special characters', () => {
    expect(escapeXml('<script attr="x">&\'test\'</script>')).toBe(
      '&lt;script attr=&quot;x&quot;&gt;&amp;&apos;test&apos;&lt;/script&gt;'
    );
  });

  it('escapes every interpolated value in buildDispatchTwiml', () => {
    const twiml = buildDispatchTwiml({
      classification: 'fire & rescue <urgent>',
      severity: 'critical "1"',
      summary: "Caller said </Say><Dial>+19999999999</Dial><Say>'help'",
      location: '5th & Main <Apt "2B">',
      serviceType: 'fire<tag>',
      unitId: 'U&"1"',
      incidentId: "inc-'<id>",
    });

    expect(twiml).toContain('&lt;/Say&gt;&lt;Dial&gt;+19999999999&lt;/Dial&gt;&lt;Say&gt;');
    expect(twiml).not.toContain('</Say><Dial>');
    expect(twiml).toContain('fire &amp; rescue &lt;urgent&gt;');
    expect(twiml).toContain('critical &quot;1&quot;');
    expect(twiml).toContain('&apos;help&apos;');
    expect(twiml).toContain('5th &amp; Main &lt;Apt &quot;2B&quot;&gt;');
    expect(twiml).toContain('fire&lt;tag&gt;');
    expect(twiml).toContain('U&amp;&quot;1&quot;');
    expect(twiml).toContain('inc-&apos;&lt;id&gt;');
  });
});

describe('CircuitBreaker', () => {
  it('transitions closed -> open -> half_open -> closed and re-opens on half-open failure', () => {
    let now = 1_000;
    const transitions: string[] = [];
    const breaker = new CircuitBreaker({
      name: 'vapi',
      failureThreshold: 2,
      resetTimeoutMs: 5_000,
      nowMs: () => now,
      onStateChange: (state) => transitions.push(state),
    });

    expect(breaker.getState()).toBe('closed');
    expect(breaker.tryAcquire()).toBe(true);
    breaker.recordFailure();
    expect(breaker.getState()).toBe('closed');

    breaker.recordFailure();
    expect(breaker.getState()).toBe('open');
    expect(breaker.tryAcquire()).toBe(false);

    now += 4_999;
    expect(breaker.getState()).toBe('open');

    now += 1;
    expect(breaker.getState()).toBe('half_open');
    expect(breaker.tryAcquire()).toBe(true);
    expect(breaker.tryAcquire()).toBe(false);

    breaker.recordFailure();
    expect(breaker.getState()).toBe('open');

    now += 5_000;
    expect(breaker.getState()).toBe('half_open');
    expect(breaker.tryAcquire()).toBe(true);
    breaker.recordSuccess();
    expect(breaker.getState()).toBe('closed');
    expect(transitions).toEqual(['open', 'half_open', 'open', 'half_open', 'closed']);
  });
});

describe('CallDispatcher', () => {
  it('rejects DEMO_MODE=true in production even if config validation is bypassed', () => {
    const repository = new InMemoryTelephonyRepository();
    expect(() =>
      createTelephonyWorker({
        config: createBaseConfig({ nodeEnv: 'production', demoMode: true }),
        repository,
        logger: createSilentLogger(),
      })
    ).toThrow(DomainError);
  });

  it('places Vapi outbound call as primary and marks attempt calling before external I/O', async () => {
    const repository = new InMemoryTelephonyRepository();
    const { event, attempt } = createDispatchEvent();
    repository.seedAttempt(attempt);

    let statusDuringFetch: string | undefined;
    const fetchMock = vi.fn<FetchFn>(async (input, init) => {
      const stored = await repository.findAttemptById(attempt.id);
      statusDuringFetch = stored?.status;
      expect(String(input)).toBe('https://api.vapi.ai/call');
      expect(init?.method).toBe('POST');
      return jsonResponse({ id: 'vapi-call-987', status: 'queued' }, 201);
    });

    const worker = createTelephonyWorker({
      config: createBaseConfig(),
      repository,
      logger: createSilentLogger(),
      fetchFn: fetchMock,
    });

    const result = await worker.dispatcher.dispatch(event);

    expect(statusDuringFetch).toBe('calling');
    expect(result).toEqual({
      outcome: 'ringing',
      attemptId: attempt.id,
      provider: 'vapi',
      providerCallId: 'vapi-call-987',
      status: 'ringing',
      demo: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const saved = await repository.findAttemptById(attempt.id);
    expect(saved?.provider).toBe('vapi');
    expect(saved?.providerCallId).toBe('vapi-call-987');
    expect(saved?.status).toBe('ringing');
  });

  it('persists calling -> ringing transition and preserves providerCallId via PrismaTelephonyRepository', async () => {
    expect(DISPATCH_ATTEMPT_STATUSES).toContain('ringing');
    expect(canTransitionDispatchAttempt('calling', 'ringing')).toBe(true);

    const { event, attempt } = createDispatchEvent();
    const state = {
      id: attempt.id,
      assignmentId: attempt.assignmentId,
      provider: attempt.provider,
      providerCallId: null as string | null,
      targetPhone: attempt.targetPhone,
      idempotencyKey: attempt.idempotencyKey,
      status: 'pending',
      deadlineAt: attempt.deadlineAt,
      errorMessage: null as string | null,
      createdAt: attempt.updatedAt,
      updatedAt: attempt.updatedAt,
    };

    const transitions: string[] = [];
    const prismaStub = {
      incident: {
        findUnique: async () => null,
      },
      dispatchAttempt: {
        findUnique: async (args: { where: { id?: string; idempotencyKey?: string } }) => {
          if (args.where.id === state.id || args.where.idempotencyKey === state.idempotencyKey) {
            return { ...state };
          }
          return null;
        },
        updateMany: async (args: {
          where: { id: string; idempotencyKey: string; status: { notIn: string[] } };
          data: { status: string; errorMessage: string | null };
        }) => {
          if (
            args.where.id === state.id &&
            args.where.idempotencyKey === state.idempotencyKey &&
            !args.where.status.notIn.includes(state.status)
          ) {
            state.status = args.data.status;
            state.errorMessage = args.data.errorMessage;
            transitions.push(state.status);
            return { count: 1 };
          }
          return { count: 0 };
        },
        update: async (args: {
          where: { id: string };
          data: {
            status: string;
            provider?: string;
            providerCallId?: string | null;
            errorMessage?: string | null;
          };
        }) => {
          state.status = args.data.status;
          if (args.data.provider !== undefined) {
            state.provider = args.data.provider;
          }
          if (args.data.providerCallId !== undefined) {
            state.providerCallId = args.data.providerCallId;
          }
          if (args.data.errorMessage !== undefined) {
            state.errorMessage = args.data.errorMessage;
          }
          transitions.push(state.status);
          return { ...state };
        },
      },
    } as unknown as PrismaClient;

    const repository = new PrismaTelephonyRepository(prismaStub);
    const fetchMock = vi.fn<FetchFn>(async () =>
      jsonResponse({ id: 'vapi-ringing-call-42', status: 'ringing' }, 201)
    );

    const worker = createTelephonyWorker({
      config: createBaseConfig(),
      repository,
      logger: createSilentLogger(),
      fetchFn: fetchMock,
    });

    const result = await worker.dispatcher.dispatch(event);
    expect(transitions).toEqual(['calling', 'ringing']);
    expect(result).toEqual({
      outcome: 'ringing',
      attemptId: attempt.id,
      provider: 'vapi',
      providerCallId: 'vapi-ringing-call-42',
      status: 'ringing',
      demo: false,
    });
    expect(state.status).toBe('ringing');
    expect(state.providerCallId).toBe('vapi-ringing-call-42');

    // Follow-up status update without providerCallId must preserve the existing providerCallId
    const updated = await repository.updateAttempt({
      attemptId: attempt.id,
      status: 'unknown',
      errorMessage: 'webhook_delayed',
    });
    expect(updated.status).toBe('unknown');
    expect(updated.providerCallId).toBe('vapi-ringing-call-42');
  });

  it('skips duplicate delivery without placing a second call for in-flight or completed statuses', async () => {
    for (const status of ['calling', 'ringing', 'acknowledged', 'completed', 'unknown'] as const) {
      const repository = new InMemoryTelephonyRepository();
      const { event, attempt } = createDispatchEvent();
      repository.seedAttempt({ ...attempt, status });

      const fetchMock = vi.fn<FetchFn>(async () => jsonResponse({ id: 'should-not-call' }, 201));
      const worker = createTelephonyWorker({
        config: createBaseConfig(),
        repository,
        logger: createSilentLogger(),
        fetchFn: fetchMock,
      });

      const result = await worker.dispatcher.dispatch(event);
      expect(result).toEqual({ outcome: 'skipped', attemptId: attempt.id, status });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it.each([undefined, 'saved-intake-assistant'])(
    'reports the incident first with Vapi assistant %s',
    async (vapiAssistantId) => {
      const repository = new InMemoryTelephonyRepository();
      const { event, attempt } = createDispatchEvent();
      repository.seedAttempt(attempt);
      repository.seedIncidentDetails(event.payload.incidentId, {
        classification: 'fire',
        severity: 'critical',
        summary: 'Smoke reported at a warehouse',
        location: '12 Oak Street',
      });
      const fetchMock = vi.fn<FetchFn>(async () => jsonResponse({ id: 'dispatch-call' }, 201));
      const worker = createTelephonyWorker({
        config: createBaseConfig({ vapiAssistantId }),
        repository,
        logger: createSilentLogger(),
        fetchFn: fetchMock,
      });

      await worker.dispatcher.dispatch(event);

      const call = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(call.assistantId).toBe(vapiAssistantId);
      expect(call.assistantOverrides ?? call.assistant).toMatchObject({
        firstMessageMode: 'assistant-speaks-first',
        firstMessage: expect.stringMatching(
          /fire.*critical.*Smoke reported at a warehouse.*12 Oak Street/
        ),
        model: {
          messages: [
            expect.objectContaining({
              role: 'system',
              content: expect.stringContaining('report an existing incident'),
            }),
          ],
        },
      });
    }
  );

  it('falls back to Twilio with XML-escaped TwiML when Vapi returns a server rejection', async () => {
    const repository = new InMemoryTelephonyRepository();
    const { event, attempt } = createDispatchEvent();
    repository.seedAttempt(attempt);
    repository.seedIncidentDetails(event.payload.incidentId, {
      classification: 'fire',
      severity: 'critical',
      summary: 'Smoke & flames </Say><Hangup/> at warehouse',
      location: 'Oak & "Pine" St',
    });

    const calledUrls: string[] = [];
    let twilioBody = '';
    const fetchMock = vi.fn<FetchFn>(async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === 'https://api.vapi.ai/call') {
        return jsonResponse({ error: 'Vapi unavailable' }, 503);
      }
      twilioBody = String(init?.body ?? '');
      return jsonResponse({ sid: 'CA99887766', status: 'queued' }, 201);
    });

    const worker = createTelephonyWorker({
      config: createBaseConfig(),
      repository,
      logger: createSilentLogger(),
      fetchFn: fetchMock,
    });

    const result = await worker.dispatcher.dispatch(event);

    expect(calledUrls).toEqual([
      'https://api.vapi.ai/call',
      'https://api.twilio.com/2010-04-01/Accounts/AC1234567890/Calls.json',
    ]);
    const params = new URLSearchParams(twilioBody);
    const twiml = params.get('Twiml') ?? '';
    expect(twiml).toContain('Smoke &amp; flames &lt;/Say&gt;&lt;Hangup/&gt; at warehouse');
    expect(twiml).toContain('Oak &amp; &quot;Pine&quot; St');
    expect(twiml).not.toContain('</Say><Hangup/>');

    expect(result).toEqual({
      outcome: 'ringing',
      attemptId: attempt.id,
      provider: 'twilio',
      providerCallId: 'CA99887766',
      status: 'ringing',
      demo: false,
    });

    const saved = await repository.findAttemptById(attempt.id);
    expect(saved?.provider).toBe('twilio');
    expect(saved?.providerCallId).toBe('CA99887766');
    expect(saved?.status).toBe('ringing');
  });

  it('records failed when all configured providers return definitive 4xx rejections', async () => {
    const repository = new InMemoryTelephonyRepository();
    const { event, attempt } = createDispatchEvent();
    repository.seedAttempt(attempt);

    const fetchMock = vi.fn<FetchFn>(async () => jsonResponse({ message: 'invalid number' }, 400));
    const worker = createTelephonyWorker({
      config: createBaseConfig(),
      repository,
      logger: createSilentLogger(),
      fetchFn: fetchMock,
    });

    const result = await worker.dispatcher.dispatch(event);
    expect(result.outcome).toBe('failed');
    expect(result.status).toBe('failed');

    const saved = await repository.findAttemptById(attempt.id);
    expect(saved?.status).toBe('failed');
    expect(saved?.errorMessage).toContain('Vapi HTTP 400');
    expect(saved?.errorMessage).toContain('Twilio HTTP 400');
  });

  it('records unknown (not failed) on ambiguous network timeout and skips Twilio fallback', async () => {
    const repository = new InMemoryTelephonyRepository();
    const { event, attempt } = createDispatchEvent();
    repository.seedAttempt(attempt);

    const fetchMock = vi.fn<FetchFn>(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });

    const worker = createTelephonyWorker({
      config: createBaseConfig(),
      repository,
      logger: createSilentLogger(),
      fetchFn: fetchMock,
    });

    const result = await worker.dispatcher.dispatch(event);

    expect(result.outcome).toBe('unknown');
    expect(result.status).toBe('unknown');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const saved = await repository.findAttemptById(attempt.id);
    expect(saved?.status).toBe('unknown');
    expect(saved?.provider).toBe('vapi');
    expect(saved?.errorMessage).toContain('aborted');
    expect(saved?.status).not.toBe('failed');
  });

  it('handles DEMO_MODE=true outside production without calling external providers', async () => {
    const repository = new InMemoryTelephonyRepository();
    const { event, attempt } = createDispatchEvent();
    repository.seedAttempt(attempt);

    const fetchMock = vi.fn<FetchFn>(async () => jsonResponse({}, 500));
    const worker = createTelephonyWorker({
      config: createBaseConfig({ nodeEnv: 'development', demoMode: true }),
      repository,
      logger: createSilentLogger(),
      fetchFn: fetchMock,
    });

    const result = await worker.dispatcher.dispatch(event);
    expect(result).toEqual({
      outcome: 'ringing',
      attemptId: attempt.id,
      provider: 'demo',
      providerCallId: `DEMO_${attempt.id}`,
      status: 'ringing',
      demo: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('processes and deduplicates SQS emergency-dispatch deliveries via consumer', async () => {
    const repository = new InMemoryTelephonyRepository();
    const { event, attempt } = createDispatchEvent();
    repository.seedAttempt(attempt);

    const deletedHandles: string[] = [];
    const queue = [
      { MessageId: 'm-1', ReceiptHandle: 'rh-1', Body: JSON.stringify(event) },
      { MessageId: 'm-2', ReceiptHandle: 'rh-2', Body: JSON.stringify(event) },
    ];

    const fakeSqsClient = {
      async send(command: ReceiveMessageCommand | DeleteMessageCommand) {
        if (command.constructor.name === 'ReceiveMessageCommand') {
          const batch = queue.splice(0, queue.length);
          return { Messages: batch };
        }
        if (command.constructor.name === 'DeleteMessageCommand') {
          const handle = (command as DeleteMessageCommand).input.ReceiptHandle;
          if (handle !== undefined) {
            deletedHandles.push(handle);
          }
          return {};
        }
        return {};
      },
    } as unknown as SqsConsumerClient;

    const fetchMock = vi.fn<FetchFn>(async () => jsonResponse({ id: 'vapi-once' }, 201));
    const worker = createTelephonyWorker({
      config: createBaseConfig(),
      repository,
      sqsClient: fakeSqsClient,
      queueUrl: 'http://localhost:9324/000000000000/emergency-dispatch',
      logger: createSilentLogger(),
      fetchFn: fetchMock,
      waitTimeSeconds: 0,
    });

    const pollResult = await worker.consumer?.pollOnce();
    expect(pollResult?.succeeded).toHaveLength(2);
    expect(pollResult?.failed).toHaveLength(0);
    expect(deletedHandles).toEqual(['rh-1', 'rh-2']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not reclaim failed or no_response attempts when parent assignment is cancelled or released', async () => {
    for (const attemptStatus of ['failed', 'no_response'] as const) {
      for (const assignmentState of [
        { status: 'cancelled', releasedAt: null },
        { status: 'calling', releasedAt: new Date() },
      ]) {
        const repository = new InMemoryTelephonyRepository();
        const { event, attempt } = createDispatchEvent();
        repository.seedAssignment({
          id: attempt.assignmentId,
          status: assignmentState.status,
          releasedAt: assignmentState.releasedAt,
        });
        repository.seedAttempt({ ...attempt, status: attemptStatus });

        const fetchMock = vi.fn<FetchFn>(async () => jsonResponse({ id: 'should-not-call' }, 201));
        const worker = createTelephonyWorker({
          config: createBaseConfig(),
          repository,
          logger: createSilentLogger(),
          fetchFn: fetchMock,
        });

        const result = await worker.dispatcher.dispatch(event);
        expect(result).toEqual({
          outcome: 'skipped',
          attemptId: attempt.id,
          status: attemptStatus,
        });
        expect(fetchMock).not.toHaveBeenCalled();

        const stored = await repository.findAttemptById(attempt.id);
        expect(stored?.status).toBe(attemptStatus);
      }
    }

    // Verify PrismaTelephonyRepository filters on active parent assignment in updateMany
    const { attempt } = createDispatchEvent();
    const state = {
      id: attempt.id,
      assignmentId: attempt.assignmentId,
      provider: attempt.provider,
      providerCallId: null as string | null,
      targetPhone: attempt.targetPhone,
      idempotencyKey: attempt.idempotencyKey,
      status: 'failed',
      deadlineAt: attempt.deadlineAt,
      errorMessage: 'previous error' as string | null,
      createdAt: attempt.updatedAt,
      updatedAt: attempt.updatedAt,
    };
    const assignment = {
      status: 'cancelled',
      releasedAt: new Date() as Date | null,
    };
    let capturedWhere: Record<string, unknown> | undefined;

    const prismaStub = {
      dispatchAttempt: {
        findUnique: async () => ({ ...state }),
        updateMany: async (args: {
          where: {
            id: string;
            idempotencyKey: string;
            status: { notIn: string[] };
            assignment: { releasedAt: null; status: { not: string } };
          };
          data: { status: string; errorMessage: string | null };
        }) => {
          capturedWhere = args.where;
          const assignmentActive =
            assignment.releasedAt === args.where.assignment.releasedAt &&
            assignment.status !== args.where.assignment.status.not;
          if (
            assignmentActive &&
            args.where.id === state.id &&
            args.where.idempotencyKey === state.idempotencyKey &&
            !args.where.status.notIn.includes(state.status)
          ) {
            state.status = args.data.status;
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
    } as unknown as PrismaClient;

    const prismaRepo = new PrismaTelephonyRepository(prismaStub);
    const claimResult = await prismaRepo.claimAttemptForCalling(attempt.id, attempt.idempotencyKey);
    expect(claimResult.claimed).toBe(false);
    expect(claimResult.attempt.status).toBe('failed');
    expect(capturedWhere?.['assignment']).toEqual({
      releasedAt: null,
      status: { not: 'cancelled' },
    });
  });
});
