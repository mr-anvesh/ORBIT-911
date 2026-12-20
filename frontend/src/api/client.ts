import { z } from 'zod';
import {
  AdminLoginResponseSchema,
  AdminSessionSchema,
  CreateCallSessionResponseSchema,
  IncidentDetailSchema,
  IncidentMutationResponseSchema,
  IngestLocationResponseSchema,
  ListIncidentsResponseSchema,
  LogoutResponseSchema,
  ManualIntakeResponseSchema,
  ResponderAssignmentSnapshotSchema,
  SetResponderDutyResponseSchema,
  TrackingSnapshotSchema,
  TriggerDispatchResponseSchema,
} from './schemas';
import type {
  AdminLoginResponse,
  AdminSession,
  CallerLocation,
  Coordinates,
  CreateCallSessionResponse,
  IncidentDetail,
  IncidentStatus,
  IngestLocationResponse,
  ListIncidentsResponse,
  LogoutResponse,
  ManualIntakeResponse,
  ResponderAssignmentSnapshot,
  ServiceType,
  SetResponderDutyResponse,
  TrackingSnapshot,
  TriggerDispatchResponse,
} from './schemas';

const NestedErrorPayloadSchema = z.object({
  error: z.object({
    code: z.string().min(1).optional(),
    message: z.string().min(1),
    details: z.record(z.unknown()).optional(),
  }),
});

const FlatErrorPayloadSchema = z
  .object({
    code: z.string().min(1).optional(),
    message: z.string().min(1).optional(),
    error: z.string().min(1).optional(),
    details: z.record(z.unknown()).optional(),
  })
  .refine((data) => data.message !== undefined || data.error !== undefined, {
    message: 'Expected error or message field',
  });

export interface ApiErrorOptions {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

/**
 * Structured HTTP error returned by the ORBIT API Gateway client.
 */
export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  public constructor(options: ApiErrorOptions) {
    super(options.message);
    this.name = 'ApiError';
    this.status = options.status;
    this.code = options.code;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export interface ApiClientConfig {
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly credentials?: RequestCredentials;
}

export interface AdminLoginInput {
  readonly email: string;
  readonly password: string;
}

export interface CreateCallSessionInput {
  readonly jurisdictionId?: string;
  readonly callerPhone?: string;
  readonly callerLocation?: CallerLocation;
}

export interface SubmitManualIntakeInput {
  readonly transcript: string;
  readonly callerPhone?: string;
  readonly callerLocation?: CallerLocation;
  readonly correlationId?: string;
  readonly jurisdictionId?: string;
}

export interface ListIncidentsInput {
  readonly status?: IncidentStatus;
  readonly cursor?: string;
  readonly limit?: number;
  readonly jurisdictionId?: string;
}

export interface ApproveIncidentInput {
  readonly expectedVersion: number;
  readonly notes?: string;
  readonly dispatchServices?: readonly ServiceType[];
}

export interface RejectIncidentInput {
  readonly expectedVersion: number;
  readonly reason: string;
}

export interface ResolveIncidentInput {
  readonly expectedVersion: number;
  readonly notes?: string;
}

export interface TriggerDispatchInput {
  readonly expectedIncidentVersion: number;
  readonly idempotencyKey: string;
  readonly services?: readonly ServiceType[];
}

export interface AcknowledgeAssignmentInput {
  readonly accepted?: boolean;
  readonly notes?: string;
  readonly unitId?: string;
}

export interface AcknowledgeAssignmentResponse {
  readonly assignment: ResponderAssignmentSnapshot | null;
}

export interface LocationPingInput {
  readonly lat: number;
  readonly lng: number;
  readonly accuracy?: number;
  readonly heading?: number;
  readonly observedAt: string;
  readonly seq: number;
}

export interface SetResponderDutyInput {
  readonly unitId: string;
  readonly serviceType: ServiceType;
  readonly status: 'off-duty' | 'on-duty';
  readonly phoneNumber?: string;
  readonly location?: Coordinates;
}

function normalizeBaseUrl(rawBaseUrl?: string): string {
  if (!rawBaseUrl) {
    return '';
  }
  return rawBaseUrl.endsWith('/') ? rawBaseUrl.slice(0, -1) : rawBaseUrl;
}

function buildApiUrl(baseUrl: string, path: string): string {
  if (!path.startsWith('/v1/')) {
    throw new Error(`API client paths must begin with /v1/, received "${path}"`);
  }
  return `${baseUrl}${path}`;
}

async function parseErrorResponse(response: Response): Promise<ApiError> {
  const status = response.status;
  let rawBody: unknown = null;

  try {
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      rawBody = await response.json();
    } else {
      const text = await response.text();
      if (text.trim().length > 0) {
        try {
          rawBody = JSON.parse(text);
        } catch {
          return new ApiError({
            status,
            code: `HTTP_${status}`,
            message: text,
          });
        }
      }
    }
  } catch {
    return new ApiError({
      status,
      code: `HTTP_${status}`,
      message: response.statusText || `Request failed with status ${status}`,
    });
  }

  const nested = NestedErrorPayloadSchema.safeParse(rawBody);
  if (nested.success) {
    return new ApiError({
      status,
      code: nested.data.error.code ?? `HTTP_${status}`,
      message: nested.data.error.message,
      details: nested.data.error.details,
    });
  }

  const flat = FlatErrorPayloadSchema.safeParse(rawBody);
  if (flat.success) {
    return new ApiError({
      status,
      code: flat.data.code ?? `HTTP_${status}`,
      message: flat.data.message ?? flat.data.error ?? `Request failed with status ${status}`,
      details: flat.data.details,
    });
  }

  return new ApiError({
    status,
    code: `HTTP_${status}`,
    message: response.statusText || `Request failed with status ${status}`,
  });
}

function encodeQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      search.set(key, String(value));
    }
  }
  const encoded = search.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}

export class OrbitApiClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly credentials: RequestCredentials;

  public constructor(config: ApiClientConfig = {}) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? import.meta.env.VITE_API_BASE_URL);
    this.credentials = config.credentials ?? 'include';
    this.fetchFn = config.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async request<Schema extends z.ZodTypeAny>(
    path: string,
    schema: Schema,
    options: {
      readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
      readonly signal?: AbortSignal;
    } = {}
  ): Promise<z.output<Schema>> {
    const url = buildApiUrl(this.baseUrl, path);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...options.headers,
    };

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const response = await this.fetchFn(url, {
      method: options.method ?? 'GET',
      credentials: this.credentials,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    const rawJson: unknown = response.status === 204 ? {} : await response.json();
    const parsed = schema.safeParse(rawJson);
    if (!parsed.success) {
      throw new ApiError({
        status: response.status,
        code: 'INVALID_RESPONSE',
        message: `Gateway response validation failed for ${path}`,
        details: { issues: parsed.error.issues },
      });
    }

    return parsed.data;
  }

  public loginAdmin(input: AdminLoginInput): Promise<AdminLoginResponse> {
    return this.request('/v1/auth/admin/login', AdminLoginResponseSchema, {
      method: 'POST',
      body: input,
    });
  }

  public refreshAdminSession(): Promise<AdminLoginResponse> {
    return this.request('/v1/auth/admin/refresh', AdminLoginResponseSchema, {
      method: 'POST',
    });
  }

  public logoutAdmin(): Promise<LogoutResponse> {
    return this.request('/v1/auth/admin/logout', LogoutResponseSchema, {
      method: 'POST',
    });
  }

  public async getAdminSession(): Promise<AdminSession> {
    const wrappedSchema = z.union([z.object({ user: AdminSessionSchema }), AdminSessionSchema]);
    const result = await this.request('/v1/auth/admin/session', wrappedSchema);
    return 'user' in result ? result.user : result;
  }

  public createCallSession(input: CreateCallSessionInput = {}): Promise<CreateCallSessionResponse> {
    return this.request('/v1/intake/sessions', CreateCallSessionResponseSchema, {
      method: 'POST',
      body: input,
    });
  }

  public submitManualIntake(input: SubmitManualIntakeInput): Promise<ManualIntakeResponse> {
    return this.request('/v1/intake/manual', ManualIntakeResponseSchema, {
      method: 'POST',
      body: input,
    });
  }

  public listIncidents(input: ListIncidentsInput = {}): Promise<ListIncidentsResponse> {
    const query = encodeQuery({
      status: input.status,
      cursor: input.cursor,
      limit: input.limit,
      jurisdictionId: input.jurisdictionId,
    });
    return this.request(`/v1/incidents${query}`, ListIncidentsResponseSchema);
  }

  public async getIncidentDetail(incidentId: string): Promise<IncidentDetail> {
    const wrappedSchema = z.union([
      z.object({ incident: IncidentDetailSchema }),
      IncidentDetailSchema,
    ]);
    const result = await this.request(
      `/v1/incidents/${encodeURIComponent(incidentId)}`,
      wrappedSchema
    );
    return 'incident' in result ? result.incident : result;
  }

  public async approveIncident(
    incidentId: string,
    input: ApproveIncidentInput
  ): Promise<IncidentDetail> {
    const result = await this.request(
      `/v1/incidents/${encodeURIComponent(incidentId)}/approve`,
      IncidentMutationResponseSchema,
      {
        method: 'POST',
        body: input,
      }
    );
    return result.incident;
  }

  public async rejectIncident(
    incidentId: string,
    input: RejectIncidentInput
  ): Promise<IncidentDetail> {
    const result = await this.request(
      `/v1/incidents/${encodeURIComponent(incidentId)}/reject`,
      IncidentMutationResponseSchema,
      {
        method: 'POST',
        body: input,
      }
    );
    return result.incident;
  }

  public async resolveIncident(
    incidentId: string,
    input: ResolveIncidentInput
  ): Promise<IncidentDetail> {
    const result = await this.request(
      `/v1/incidents/${encodeURIComponent(incidentId)}/resolve`,
      IncidentMutationResponseSchema,
      {
        method: 'POST',
        body: input,
      }
    );
    return result.incident;
  }

  public dispatchIncident(
    incidentId: string,
    input: TriggerDispatchInput
  ): Promise<TriggerDispatchResponse> {
    return this.request(
      `/v1/incidents/${encodeURIComponent(incidentId)}/dispatch`,
      TriggerDispatchResponseSchema,
      {
        method: 'POST',
        headers: {
          'Idempotency-Key': input.idempotencyKey,
        },
        body: {
          expectedIncidentVersion: input.expectedIncidentVersion,
          idempotencyKey: input.idempotencyKey,
          services: input.services,
        },
      }
    );
  }

  public pingResponderLocation(
    input: LocationPingInput,
    unitId?: string
  ): Promise<IngestLocationResponse> {
    const trimmedUnitId = unitId?.trim();
    return this.request('/v1/responders/me/location', IngestLocationResponseSchema, {
      method: 'POST',
      ...(trimmedUnitId !== undefined && trimmedUnitId.length > 0
        ? { headers: { 'X-Unit-Id': trimmedUnitId } }
        : {}),
      body: input,
    });
  }

  public setResponderDuty(input: SetResponderDutyInput): Promise<SetResponderDutyResponse> {
    return this.request('/v1/responders/me/duty', SetResponderDutyResponseSchema, {
      method: 'POST',
      body: input,
    });
  }

  public getActiveResponderAssignment(
    unitId?: string
  ): Promise<ResponderAssignmentSnapshot | null> {
    const responseSchema = z.object({
      assignment: ResponderAssignmentSnapshotSchema.nullable(),
    });
    const trimmedUnitId = unitId?.trim();
    return this.request('/v1/responders/me/assignment', responseSchema, {
      ...(trimmedUnitId !== undefined && trimmedUnitId.length > 0
        ? { headers: { 'X-Unit-Id': trimmedUnitId } }
        : {}),
    }).then((res) => res.assignment);
  }

  public acknowledgeAssignment(
    assignmentId: string,
    input: AcknowledgeAssignmentInput = {}
  ): Promise<AcknowledgeAssignmentResponse> {
    const responseSchema = z.union([
      z.object({ assignment: ResponderAssignmentSnapshotSchema }),
      z.object({ status: z.string().optional() }).transform(() => ({ assignment: null })),
    ]);
    const unitId = input.unitId?.trim();
    return this.request(
      `/v1/dispatch/assignments/${encodeURIComponent(assignmentId)}/ack`,
      responseSchema,
      {
        method: 'POST',
        ...(unitId !== undefined && unitId.length > 0 ? { headers: { 'X-Unit-Id': unitId } } : {}),
        body: {
          assignmentId,
          accepted: input.accepted ?? true,
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
        },
      }
    );
  }

  public getTrackingSnapshot(ticketId: string, trackingToken?: string): Promise<TrackingSnapshot> {
    const query = encodeQuery({ token: trackingToken });
    return this.request(
      `/v1/tracking/${encodeURIComponent(ticketId)}${query}`,
      TrackingSnapshotSchema
    );
  }
}

export const apiClient = new OrbitApiClient();
export const standaloneResponderApi = new OrbitApiClient({ credentials: 'omit' });
