import { WsServerEventSchema } from '../api/schemas';
import type { WsServerEvent } from '../api/schemas';

export type WsConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WsSequenceGapInfo {
  readonly channel: string;
  readonly expectedSeq: number;
  readonly receivedSeq: number;
}

export interface WsStaleEventInfo {
  readonly channel: string;
  readonly currentSeq: number;
  readonly receivedSeq: number;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface OrbitWsClientOptions {
  readonly url?: string;
  readonly routePath?: string;
  readonly queryParams?: Readonly<Record<string, string | undefined>>;
  readonly channels?: readonly string[];
  readonly trackingToken?: string;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly createSocket?: WebSocketFactory;
  readonly onEvent?: (event: WsServerEvent, channel: string) => void;
  readonly onGapDetected?: (gap: WsSequenceGapInfo) => void;
  readonly onStaleEvent?: (stale: WsStaleEventInfo) => void;
  readonly onStateChange?: (state: WsConnectionState) => void;
  readonly onError?: (error: Error) => void;
}

export function getChannelForEvent(event: WsServerEvent): string {
  switch (event.type) {
    case 'incident.delta':
      return `jurisdiction:${event.jurisdictionId}:incidents`;
    case 'map.delta':
      return `jurisdiction:${event.jurisdictionId}:map`;
    case 'assignment.delta':
      return `unit:${event.unitId}:assignments`;
    case 'tracking.delta':
      return `incident:${event.incidentId}:tracking`;
    case 'heartbeat':
      return 'system:heartbeat';
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export function resolveDefaultWsUrl(
  explicitUrl?: string,
  trackingToken?: string,
  routePath?: string,
  queryParams?: Readonly<Record<string, string | undefined>>
): string {
  const configured = explicitUrl ?? import.meta.env.VITE_WS_BASE_URL;
  let base: string;
  if (configured && configured.length > 0) {
    base = configured;
  } else if (typeof window !== 'undefined' && window.location) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    base = `${protocol}//${window.location.host}/ws`;
  } else {
    base = 'ws://localhost:4010/ws';
  }

  const normalizedBase = base.replace(/\/+$/, '');
  const normalizedRoute =
    routePath && routePath.length > 0
      ? routePath.startsWith('/')
        ? routePath
        : `/${routePath}`
      : '';
  let target = `${normalizedBase}${normalizedRoute}`;

  const params = new URLSearchParams();
  if (queryParams) {
    for (const [key, value] of Object.entries(queryParams)) {
      if (value !== undefined && value.length > 0) {
        params.set(key, value);
      }
    }
  }
  if (trackingToken) {
    params.set('token', trackingToken);
  }

  const encoded = params.toString();
  if (encoded.length === 0) {
    return target;
  }
  const separator = target.includes('?') ? '&' : '?';
  target = `${target}${separator}${encoded}`;
  return target;
}

/**
 * Reconnect-capable WebSocket client enforcing per-channel monotonic `seq` watermarks
 * and invoking `onGapDetected` whenever a sequence gap requires snapshot resync.
 */
function createBrowserWebSocket(targetUrl: string): WebSocketLike {
  const native = new WebSocket(targetUrl);
  const wrapper: WebSocketLike = {
    get readyState() {
      return native.readyState;
    },
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send(data: string) {
      native.send(data);
    },
    close(code?: number, reason?: string) {
      native.close(code, reason);
    },
  };
  native.onopen = (ev) => wrapper.onopen?.(ev);
  native.onclose = (ev) => wrapper.onclose?.(ev);
  native.onerror = (ev) => wrapper.onerror?.(ev);
  native.onmessage = (ev) => wrapper.onmessage?.({ data: ev.data });
  return wrapper;
}

export class OrbitWsClient {
  private readonly url: string;
  private readonly channels: string[];
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly createSocket: WebSocketFactory;
  private readonly onEvent?: (event: WsServerEvent, channel: string) => void;
  private readonly onGapDetected?: (gap: WsSequenceGapInfo) => void;
  private readonly onStaleEvent?: (stale: WsStaleEventInfo) => void;
  private readonly onStateChange?: (state: WsConnectionState) => void;
  private readonly onError?: (error: Error) => void;

  private readonly watermarks = new Map<string, number>();
  private socket: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private manuallyClosed = false;
  private state: WsConnectionState = 'disconnected';

  public constructor(options: OrbitWsClientOptions = {}) {
    this.url = resolveDefaultWsUrl(
      options.url,
      options.trackingToken,
      options.routePath,
      options.queryParams
    );
    this.channels = [...(options.channels ?? [])];
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30000;
    this.createSocket = options.createSocket ?? createBrowserWebSocket;
    this.onEvent = options.onEvent;
    this.onGapDetected = options.onGapDetected;
    this.onStaleEvent = options.onStaleEvent;
    this.onStateChange = options.onStateChange;
    this.onError = options.onError;
  }

  public getState(): WsConnectionState {
    return this.state;
  }

  public getWatermark(channel: string): number | undefined {
    return this.watermarks.get(channel);
  }

  public resetWatermark(channel: string, seq?: number): void {
    if (seq === undefined) {
      this.watermarks.delete(channel);
    } else {
      this.watermarks.set(channel, seq);
    }
  }

  public connect(): void {
    if (this.socket !== null) {
      return;
    }

    this.manuallyClosed = false;
    this.clearReconnectTimer();
    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    const ws = this.createSocket(this.url);
    this.socket = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      this.setState('connected');
      if (this.channels.length > 0) {
        ws.send(JSON.stringify({ type: 'subscribe', channels: this.channels }));
      }
    };

    ws.onmessage = (messageEvent) => {
      this.handleIncomingData(messageEvent.data);
    };

    ws.onerror = () => {
      this.onError?.(new Error('WebSocket transport error'));
    };

    ws.onclose = () => {
      this.socket = null;
      if (this.manuallyClosed) {
        this.setState('disconnected');
        return;
      }
      this.scheduleReconnect();
    };
  }

  public disconnect(): void {
    this.manuallyClosed = true;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    if (this.socket !== null) {
      const active = this.socket;
      this.socket = null;
      active.close(1000, 'Client disconnected');
    }
    this.setState('disconnected');
  }

  /**
   * Parses and validates an incoming WebSocket message, checking per-channel monotonic sequence numbers.
   * Returns whether the event was accepted as monotonic (no gap and not stale).
   */
  public handleIncomingData(rawData: unknown): boolean {
    let parsedJson: unknown;
    if (typeof rawData === 'string') {
      try {
        parsedJson = JSON.parse(rawData);
      } catch {
        this.onError?.(new Error('Received non-JSON WebSocket frame'));
        return false;
      }
    } else {
      parsedJson = rawData;
    }

    const result = WsServerEventSchema.safeParse(parsedJson);
    if (!result.success) {
      this.onError?.(new Error(`Invalid WebSocket event payload: ${result.error.message}`));
      return false;
    }

    const event = result.data;
    const channel = getChannelForEvent(event);
    const previousSeq = this.watermarks.get(channel);

    if (previousSeq === undefined) {
      this.watermarks.set(channel, event.seq);
      this.onEvent?.(event, channel);
      return true;
    }

    if (event.seq <= previousSeq) {
      this.onStaleEvent?.({
        channel,
        currentSeq: previousSeq,
        receivedSeq: event.seq,
      });
      return false;
    }

    const expectedSeq = previousSeq + 1;
    this.watermarks.set(channel, event.seq);

    if (event.seq > expectedSeq) {
      this.onGapDetected?.({
        channel,
        expectedSeq,
        receivedSeq: event.seq,
      });
    }

    this.onEvent?.(event, channel);
    return event.seq === expectedSeq;
  }

  private setState(next: WsConnectionState): void {
    if (this.state !== next) {
      this.state = next;
      this.onStateChange?.(next);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const delay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * Math.pow(2, this.reconnectAttempt)
    );
    this.reconnectAttempt += 1;
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyClosed) {
        this.connect();
      }
    }, delay);
  }
}
