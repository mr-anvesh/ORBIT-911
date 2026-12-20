import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const BASE64_16_BYTE_KEY_REGEX = /^[A-Za-z0-9+/]{22}==$/;
const MAX_CONTROL_PAYLOAD_BYTES = 125;

export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 65_536;

export const WS_OPCODES = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

export type WsOpcode = (typeof WS_OPCODES)[keyof typeof WS_OPCODES];

export interface DecodedWsFrame {
  readonly opcode: WsOpcode;
  readonly payload: Buffer;
}

export interface WsProtocolError {
  readonly code: number;
  readonly reason: string;
}

export interface EncodeFrameOptions {
  readonly masked?: boolean;
  readonly maskKey?: Buffer;
  readonly fin?: boolean;
}

const VALID_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function isValidCloseCode(code: number): boolean {
  if (code >= 1000 && code <= 1014) {
    return code !== 1004 && code !== 1005 && code !== 1006;
  }
  return code >= 3000 && code <= 4999;
}

function isControlOpcode(opcode: number): boolean {
  return (opcode & 0x08) !== 0;
}

function isKnownOpcode(opcode: number): opcode is WsOpcode {
  return (
    opcode === WS_OPCODES.CONTINUATION ||
    opcode === WS_OPCODES.TEXT ||
    opcode === WS_OPCODES.BINARY ||
    opcode === WS_OPCODES.CLOSE ||
    opcode === WS_OPCODES.PING ||
    opcode === WS_OPCODES.PONG
  );
}

function applyMask(data: Buffer, maskKey: Buffer): Buffer {
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const byte = data[i] ?? 0;
    const mask = maskKey[i & 3] ?? 0;
    out[i] = byte ^ mask;
  }
  return out;
}

/**
 * Computes the RFC 6455 `Sec-WebSocket-Accept` digest for a client handshake key.
 */
export function computeWebSocketAcceptKey(clientKey: string): string {
  return createHash('sha1').update(`${clientKey}${WS_GUID}`).digest('base64');
}

/**
 * Encodes a single RFC 6455 frame. Server-to-client frames are unmasked by default.
 */
export function encodeWsFrame(
  opcode: WsOpcode,
  payload: Buffer,
  options: EncodeFrameOptions = {}
): Buffer {
  const fin = options.fin ?? true;
  const masked = options.masked ?? false;
  const length = payload.length;

  let headerLength = 2;
  if (length >= 126 && length <= 0xffff) {
    headerLength += 2;
  } else if (length > 0xffff) {
    headerLength += 8;
  }

  let maskKey: Buffer | undefined;
  if (masked) {
    maskKey = options.maskKey ?? randomBytes(4);
    if (maskKey.length !== 4) {
      throw new Error('WebSocket maskKey must be exactly 4 bytes');
    }
    headerLength += 4;
  }

  const header = Buffer.allocUnsafe(headerLength);
  header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  const maskBit = masked ? 0x80 : 0x00;
  let offset = 2;
  if (length < 126) {
    header[1] = maskBit | length;
  } else if (length <= 0xffff) {
    header[1] = maskBit | 126;
    header.writeUInt16BE(length, 2);
    offset = 4;
  } else {
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
    offset = 10;
  }

  if (maskKey !== undefined) {
    maskKey.copy(header, offset);
    return Buffer.concat([header, applyMask(payload, maskKey)]);
  }

  return Buffer.concat([header, payload]);
}

/**
 * Encodes an RFC 6455 close control frame with a status code and optional UTF-8 reason.
 */
export function encodeWsCloseFrame(
  code: number,
  reason = '',
  options: EncodeFrameOptions = {}
): Buffer {
  const reasonBuffer = Buffer.from(reason, 'utf8');
  const maxReasonBytes = MAX_CONTROL_PAYLOAD_BYTES - 2;
  const safeReason =
    reasonBuffer.length > maxReasonBytes ? reasonBuffer.subarray(0, maxReasonBytes) : reasonBuffer;
  const payload = Buffer.allocUnsafe(2 + safeReason.length);
  payload.writeUInt16BE(code, 0);
  safeReason.copy(payload, 2);
  return encodeWsFrame(WS_OPCODES.CLOSE, payload, options);
}

/**
 * Streaming RFC 6455 frame decoder enforcing masking, payload limits,
 * fragmentation reassembly, and control-frame invariants.
 */
export class WsFrameDecoder {
  private readonly maxPayloadBytes: number;
  private readonly requireMasked: boolean;
  private buffer: Buffer = Buffer.alloc(0);
  private fragmentedOpcode: WsOpcode | null = null;
  private fragmentedChunks: Buffer[] = [];
  private fragmentedBytes = 0;

  public constructor(options: { maxPayloadBytes?: number; requireMasked?: boolean } = {}) {
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES;
    this.requireMasked = options.requireMasked ?? true;
  }

  /**
   * Appends incoming bytes and returns all completed data/control frames or a protocol error.
   */
  public push(chunk: Buffer): {
    readonly frames: DecodedWsFrame[];
    readonly error?: WsProtocolError;
  } {
    if (chunk.length > 0) {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    }

    const frames: DecodedWsFrame[] = [];

    while (this.buffer.length >= 2) {
      const byte0 = this.buffer[0] ?? 0;
      const byte1 = this.buffer[1] ?? 0;

      const fin = (byte0 & 0x80) !== 0;
      const rsv = byte0 & 0x70;
      const rawOpcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLength = byte1 & 0x7f;

      if (rsv !== 0) {
        return { frames, error: { code: 1002, reason: 'Reserved bits must be zero' } };
      }

      if (!isKnownOpcode(rawOpcode)) {
        return { frames, error: { code: 1002, reason: 'Unsupported opcode' } };
      }

      if (this.requireMasked && !masked) {
        return { frames, error: { code: 1002, reason: 'Client frames must be masked' } };
      }

      if (!this.requireMasked && masked) {
        return { frames, error: { code: 1002, reason: 'Server frames must not be masked' } };
      }

      const control = isControlOpcode(rawOpcode);
      if (control) {
        if (!fin) {
          return { frames, error: { code: 1002, reason: 'Control frames must not be fragmented' } };
        }
        if (payloadLength > MAX_CONTROL_PAYLOAD_BYTES) {
          return {
            frames,
            error: { code: 1002, reason: 'Control frame payload exceeds 125 bytes' },
          };
        }
      }

      let offset = 2;
      if (payloadLength === 126) {
        if (this.buffer.length < offset + 2) {
          break;
        }
        payloadLength = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLength === 127) {
        if (this.buffer.length < offset + 8) {
          break;
        }
        const extended = this.buffer.readBigUInt64BE(offset);
        if (extended > BigInt(this.maxPayloadBytes)) {
          return { frames, error: { code: 1009, reason: 'Payload exceeds maximum allowed size' } };
        }
        payloadLength = Number(extended);
        offset += 8;
      }

      if (payloadLength > this.maxPayloadBytes) {
        return { frames, error: { code: 1009, reason: 'Payload exceeds maximum allowed size' } };
      }

      const maskLength = masked ? 4 : 0;
      const frameEnd = offset + maskLength + payloadLength;
      if (this.buffer.length < frameEnd) {
        break;
      }

      let payload: Buffer;
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
        const rawPayload = this.buffer.subarray(offset, frameEnd);
        payload = applyMask(rawPayload, maskKey);
      } else {
        payload = Buffer.from(this.buffer.subarray(offset, frameEnd));
      }

      this.buffer = this.buffer.subarray(frameEnd);

      if (control) {
        if (rawOpcode === WS_OPCODES.CLOSE) {
          const closeValidation = this.validateClosePayload(payload);
          if (closeValidation !== undefined) {
            return { frames, error: closeValidation };
          }
        }
        frames.push({ opcode: rawOpcode, payload });
        continue;
      }

      if (rawOpcode === WS_OPCODES.CONTINUATION) {
        if (this.fragmentedOpcode === null) {
          return { frames, error: { code: 1002, reason: 'Unexpected continuation frame' } };
        }
        this.fragmentedBytes += payload.length;
        if (this.fragmentedBytes > this.maxPayloadBytes) {
          return {
            frames,
            error: { code: 1009, reason: 'Fragmented payload exceeds maximum allowed size' },
          };
        }
        this.fragmentedChunks.push(payload);
        if (fin) {
          const completeOpcode = this.fragmentedOpcode;
          const completePayload = Buffer.concat(this.fragmentedChunks, this.fragmentedBytes);
          this.fragmentedOpcode = null;
          this.fragmentedChunks = [];
          this.fragmentedBytes = 0;

          if (completeOpcode === WS_OPCODES.TEXT && !isValidUtf8(completePayload)) {
            return { frames, error: { code: 1007, reason: 'Invalid UTF-8 text payload' } };
          }
          frames.push({ opcode: completeOpcode, payload: completePayload });
        }
        continue;
      }

      if (this.fragmentedOpcode !== null) {
        return {
          frames,
          error: { code: 1002, reason: 'Expected continuation frame before new data frame' },
        };
      }

      if (!fin) {
        this.fragmentedOpcode = rawOpcode;
        this.fragmentedChunks = [payload];
        this.fragmentedBytes = payload.length;
        continue;
      }

      if (rawOpcode === WS_OPCODES.TEXT && !isValidUtf8(payload)) {
        return { frames, error: { code: 1007, reason: 'Invalid UTF-8 text payload' } };
      }

      frames.push({ opcode: rawOpcode, payload });
    }

    return { frames };
  }

  private validateClosePayload(payload: Buffer): WsProtocolError | undefined {
    if (payload.length === 0) {
      return undefined;
    }
    if (payload.length === 1) {
      return { code: 1002, reason: 'Close frame payload cannot be 1 byte' };
    }
    const code = payload.readUInt16BE(0);
    if (!isValidCloseCode(code)) {
      return { code: 1002, reason: `Invalid close code: ${code}` };
    }
    if (payload.length > 2 && !isValidUtf8(payload.subarray(2))) {
      return { code: 1007, reason: 'Close reason must be valid UTF-8' };
    }
    return undefined;
  }
}

function isValidUtf8(buffer: Buffer): boolean {
  try {
    VALID_UTF8_DECODER.decode(buffer);
    return true;
  } catch {
    return false;
  }
}

export interface WsConnectionEvents {
  message: [text: string];
  binary: [payload: Buffer];
  pong: [payload: Buffer];
  close: [code: number, reason: string];
  error: [error: Error];
}

/**
 * Server-side RFC 6455 WebSocket connection backed by a Node `Duplex` socket.
 */
export class WsConnection extends EventEmitter<WsConnectionEvents> {
  public readonly id: string;
  private readonly socket: Duplex;
  private readonly decoder: WsFrameDecoder;
  private closed = false;
  private closeFrameSent = false;

  public constructor(
    id: string,
    socket: Duplex,
    options: { maxPayloadBytes?: number; head?: Buffer } = {}
  ) {
    super();
    this.id = id;
    this.socket = socket;
    this.decoder = new WsFrameDecoder({
      maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES,
      requireMasked: true,
    });

    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    socket.on('end', () => {
      if (!socket.destroyed) {
        socket.end();
      }
      this.finalizeClose(1006, 'Connection ended');
    });
    socket.on('close', () => this.finalizeClose(1006, 'Socket closed'));
    socket.on('error', (error: Error) => {
      if (!this.closed) {
        this.emit('error', error);
      }
      this.finalizeClose(1006, error.message);
    });

    if (options.head !== undefined && options.head.length > 0) {
      this.handleData(options.head);
    }
  }

  public get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  public sendText(text: string): boolean {
    if (!this.isOpen) {
      return false;
    }
    try {
      const payload = Buffer.from(text, 'utf8');
      this.socket.write(encodeWsFrame(WS_OPCODES.TEXT, payload));
      return true;
    } catch {
      this.finalizeClose(1006, 'Write failed');
      return false;
    }
  }

  public ping(payload: Buffer = Buffer.alloc(0)): boolean {
    if (!this.isOpen) {
      return false;
    }
    const safePayload =
      payload.length > MAX_CONTROL_PAYLOAD_BYTES
        ? payload.subarray(0, MAX_CONTROL_PAYLOAD_BYTES)
        : payload;
    try {
      this.socket.write(encodeWsFrame(WS_OPCODES.PING, safePayload));
      return true;
    } catch {
      this.finalizeClose(1006, 'Ping failed');
      return false;
    }
  }

  public pong(payload: Buffer = Buffer.alloc(0)): boolean {
    if (!this.isOpen) {
      return false;
    }
    const safePayload =
      payload.length > MAX_CONTROL_PAYLOAD_BYTES
        ? payload.subarray(0, MAX_CONTROL_PAYLOAD_BYTES)
        : payload;
    try {
      this.socket.write(encodeWsFrame(WS_OPCODES.PONG, safePayload));
      return true;
    } catch {
      this.finalizeClose(1006, 'Pong failed');
      return false;
    }
  }

  public close(code = 1000, reason = ''): void {
    if (this.closed) {
      return;
    }
    const safeCode = isValidCloseCode(code) ? code : 1000;
    if (!this.closeFrameSent && !this.socket.destroyed && this.socket.writable) {
      this.closeFrameSent = true;
      try {
        this.socket.end(encodeWsCloseFrame(safeCode, reason));
      } catch {
        this.socket.destroy();
      }
    }
    this.finalizeClose(safeCode, reason);
  }

  public destroy(): void {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
    this.finalizeClose(1006, 'Destroyed');
  }

  private handleData(chunk: Buffer): void {
    if (this.closed) {
      return;
    }

    const result = this.decoder.push(chunk);
    for (const frame of result.frames) {
      if (this.closed) {
        return;
      }
      switch (frame.opcode) {
        case WS_OPCODES.TEXT:
          this.emit('message', frame.payload.toString('utf8'));
          break;
        case WS_OPCODES.BINARY:
          this.emit('binary', frame.payload);
          break;
        case WS_OPCODES.PING:
          this.pong(frame.payload);
          break;
        case WS_OPCODES.PONG:
          this.emit('pong', frame.payload);
          break;
        case WS_OPCODES.CLOSE: {
          const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
          const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
          this.close(code, reason);
          return;
        }
        case WS_OPCODES.CONTINUATION:
          break;
      }
    }

    if (result.error !== undefined) {
      this.close(result.error.code, result.error.reason);
    }
  }

  private finalizeClose(code: number, reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.emit('close', code, reason);
  }
}

/**
 * Writes an HTTP error response directly to an upgraded raw socket and closes it.
 */
export function writeHttpUpgradeRejection(
  socket: Duplex,
  statusCode: number,
  message: string,
  code: string
): void {
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  const statusText = STATUS_CODES[statusCode] ?? 'Error';
  const body = JSON.stringify({ error: { code, message } });
  const response =
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n` +
    `Connection: close\r\n` +
    `\r\n` +
    body;

  socket.end(response);
  socket.once('finish', () => {
    socket.destroy();
  });
}

function headerIncludesToken(headerValue: string | string[] | undefined, token: string): boolean {
  if (headerValue === undefined) {
    return false;
  }
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  return raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .includes(token.toLowerCase());
}

/**
 * Validates RFC 6455 upgrade headers, writes `101 Switching Protocols`,
 * and returns an active {@link WsConnection}.
 */
export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: { id: string; maxPayloadBytes?: number }
): WsConnection | null {
  const upgradeHeader = req.headers.upgrade;
  if (typeof upgradeHeader !== 'string' || upgradeHeader.trim().toLowerCase() !== 'websocket') {
    writeHttpUpgradeRejection(socket, 400, 'Expected Upgrade: websocket', 'VALIDATION_ERROR');
    return null;
  }

  if (!headerIncludesToken(req.headers.connection, 'upgrade')) {
    writeHttpUpgradeRejection(socket, 400, 'Expected Connection: Upgrade', 'VALIDATION_ERROR');
    return null;
  }

  const versionHeader = req.headers['sec-websocket-version'];
  if (versionHeader !== '13') {
    writeHttpUpgradeRejection(
      socket,
      426,
      'Expected Sec-WebSocket-Version: 13',
      'VALIDATION_ERROR'
    );
    return null;
  }

  const rawKey = req.headers['sec-websocket-key'];
  if (typeof rawKey !== 'string' || !BASE64_16_BYTE_KEY_REGEX.test(rawKey.trim())) {
    writeHttpUpgradeRejection(socket, 400, 'Invalid Sec-WebSocket-Key', 'VALIDATION_ERROR');
    return null;
  }

  const acceptKey = computeWebSocketAcceptKey(rawKey.trim());
  const handshakeResponse =
    `HTTP/1.1 101 Switching Protocols\r\n` +
    `Upgrade: websocket\r\n` +
    `Connection: Upgrade\r\n` +
    `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
    `\r\n`;

  if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
    socket.setNoDelay(true);
  }
  socket.write(handshakeResponse);

  return new WsConnection(options.id, socket, {
    maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES,
    head,
  });
}
