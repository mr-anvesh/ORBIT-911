import {
  AiClassificationSchema,
  AiSeveritySchema,
  ServiceTypeSchema,
  type AiClassification,
  type AiSeverity,
  type CallerLocation,
  type ServiceType,
} from '@orbit/contracts';
import type { Logger } from '@orbit/observability';
import { z } from 'zod';
import { CircuitBreaker, CircuitBreakerOpenError } from '../utils/circuit-breaker.js';

export const SYSTEM_PROMPT = `You are an AI emergency dispatch classifier. Analyze the 911 call transcript and provide a structured classification.

You MUST respond with valid JSON only, no markdown, no extra text. Use this exact format:
{
  "classification": "police" | "ambulance" | "fire" | "multiple",
  "severity": "critical" | "high" | "medium" | "low",
  "summary": "Brief 1-2 sentence summary of the emergency",
  "recommendedDispatch": ["police"] | ["ambulance"] | ["fire"] | ["police", "ambulance"] | etc.,
  "estimatedResponseNeeded": "immediate" | "urgent" | "standard",
  "notes": "Any additional relevant details for dispatchers"
}

Classification rules:
- "police": crime, violence, suspicious activity, accidents, domestic disputes
- "ambulance": medical emergency, injury, unconscious person, difficulty breathing
- "fire": fire, smoke, gas leak, explosion, hazmat
- "multiple": situations requiring 2+ services (e.g., car accident with injuries = police + ambulance)

Severity rules:
- "critical": life-threatening, active shooter, structure fire, cardiac arrest
- "high": serious injury, ongoing crime, large fire
- "medium": non-life-threatening injury, property crime already occurred
- "low": noise complaint, minor incident, informational`;

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_GEMINI_MODEL = 'gemini-2.0-flash';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export type AiProviderName = 'gemini' | 'groq';
export type EstimatedResponseNeeded = 'immediate' | 'urgent' | 'standard';

export type FetchFn = typeof globalThis.fetch;

const NormalizedLowerString = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
  z.string()
);

const EstimatedResponseSchema = z
  .preprocess(
    (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
    z.enum(['immediate', 'urgent', 'standard'])
  )
  .catch('urgent');

const RawModelAnalysisSchema = z
  .object({
    classification: NormalizedLowerString.pipe(AiClassificationSchema),
    severity: NormalizedLowerString.pipe(AiSeveritySchema),
    summary: z.string().trim().min(1),
    recommendedDispatch: z.array(z.unknown()).optional(),
    estimatedResponseNeeded: EstimatedResponseSchema.optional(),
    notes: z.string().trim().optional(),
  })
  .transform((raw) => {
    const validServices: ServiceType[] = [];
    const seen = new Set<ServiceType>();

    for (const candidate of raw.recommendedDispatch ?? []) {
      const normalized = typeof candidate === 'string' ? candidate.trim().toLowerCase() : candidate;
      const parsed = ServiceTypeSchema.safeParse(normalized);
      if (parsed.success && !seen.has(parsed.data)) {
        seen.add(parsed.data);
        validServices.push(parsed.data);
      }
    }

    const recommendedDispatch: readonly ServiceType[] =
      validServices.length > 0
        ? validServices
        : raw.classification === 'multiple'
          ? ['police', 'ambulance']
          : [raw.classification];

    return {
      aiClassification: raw.classification,
      aiSeverity: raw.severity,
      aiSummary: raw.summary,
      aiRecommendedDispatch: recommendedDispatch,
      estimatedResponseNeeded: (raw.estimatedResponseNeeded ?? 'urgent') as EstimatedResponseNeeded,
      aiNotes: raw.notes ?? '',
    };
  });

const GeminiResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z.array(z.object({ text: z.string().optional() })).optional(),
          })
          .optional(),
      })
    )
    .optional(),
});

const GroqResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z
          .object({
            content: z.string().nullable().optional(),
          })
          .optional(),
      })
    )
    .optional(),
});

export interface NormalizedAiAnalysis {
  readonly aiClassification: AiClassification;
  readonly aiSeverity: AiSeverity;
  readonly aiSummary: string;
  readonly aiRecommendedDispatch: readonly ServiceType[];
  readonly estimatedResponseNeeded: EstimatedResponseNeeded;
  readonly aiNotes: string;
}

export interface AiCompletedResult extends NormalizedAiAnalysis {
  readonly aiStatus: 'completed';
  readonly provider: AiProviderName;
}

export interface AiManualReviewResult {
  readonly aiStatus: 'manual_review_required';
  readonly provider: null;
  readonly aiClassification: null;
  readonly aiSeverity: null;
  readonly aiSummary: null;
  readonly aiRecommendedDispatch: readonly [];
  readonly estimatedResponseNeeded: null;
  readonly aiNotes: string;
  readonly failureReason: string;
}

export type AiEnrichmentResult = AiCompletedResult | AiManualReviewResult;

export interface ClassifyEmergencyInput {
  readonly transcript: string | null;
  readonly location: CallerLocation | null;
}

export interface AiClassifierOptions {
  readonly geminiApiKey?: string;
  readonly geminiModel?: string;
  readonly groqApiKey?: string;
  readonly groqModel?: string;
  readonly geminiBreaker?: CircuitBreaker;
  readonly groqBreaker?: CircuitBreaker;
  readonly fetchFn?: FetchFn;
  readonly requestTimeoutMs?: number;
  readonly logger?: Logger;
}

/**
 * Strips optional markdown code fences and parses JSON returned by an LLM.
 */
export function parseModelJson(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim();

  if (cleaned.length === 0) {
    throw new Error('AI provider returned an empty JSON response');
  }

  return JSON.parse(cleaned);
}

/**
 * Validates and normalizes parsed AI classification JSON against the ORBIT domain schema.
 */
export function normalizeModelAnalysis(raw: unknown): NormalizedAiAnalysis {
  return RawModelAnalysisSchema.parse(raw);
}

function buildUserPrompt(transcript: string, location: CallerLocation | null): string {
  const locationLine = location
    ? `Caller location: Latitude ${location.lat}, Longitude ${location.lng}${
        location.address !== undefined ? `, Address: ${location.address}` : ''
      }`
    : 'Caller location: Unknown';

  return `${locationLine}

911 Call Transcript:
"""
${transcript}
"""

Provide your JSON classification:`;
}

function describeError(error: unknown): string {
  if (error instanceof CircuitBreakerOpenError) {
    return 'circuit breaker open';
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function manualReviewResult(failureReason: string): AiManualReviewResult {
  return {
    aiStatus: 'manual_review_required',
    provider: null,
    aiClassification: null,
    aiSeverity: null,
    aiSummary: null,
    aiRecommendedDispatch: [],
    estimatedResponseNeeded: null,
    aiNotes: `Manual review required: ${failureReason}`,
    failureReason,
  };
}

/**
 * Emergency dispatch transcript classifier using Gemini as primary and Groq as fallback,
 * each protected by a circuit breaker. Never fabricates a silent mock classification.
 */
export class AiClassifier {
  private readonly geminiApiKey: string | undefined;
  private readonly geminiModel: string;
  private readonly groqApiKey: string | undefined;
  private readonly groqModel: string;
  private readonly geminiBreaker: CircuitBreaker;
  private readonly groqBreaker: CircuitBreaker;
  private readonly fetchFn: FetchFn;
  private readonly requestTimeoutMs: number;
  private readonly logger: Logger | undefined;

  public constructor(options: AiClassifierOptions = {}) {
    this.geminiApiKey = options.geminiApiKey;
    this.geminiModel = options.geminiModel ?? DEFAULT_GEMINI_MODEL;
    this.groqApiKey = options.groqApiKey;
    this.groqModel = options.groqModel ?? DEFAULT_GROQ_MODEL;
    this.geminiBreaker = options.geminiBreaker ?? new CircuitBreaker({ name: 'gemini' });
    this.groqBreaker = options.groqBreaker ?? new CircuitBreaker({ name: 'groq' });
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.logger = options.logger;
  }

  public async classify(input: ClassifyEmergencyInput): Promise<AiEnrichmentResult> {
    const transcript = input.transcript?.trim() ?? '';
    if (transcript.length === 0) {
      return manualReviewResult('missing or empty call transcript');
    }

    const userPrompt = buildUserPrompt(transcript, input.location);
    const failures: string[] = [];

    if (this.geminiApiKey !== undefined) {
      try {
        const rawText = await this.geminiBreaker.execute(() =>
          this.callGemini(this.geminiApiKey ?? '', userPrompt)
        );
        const analysis = normalizeModelAnalysis(parseModelJson(rawText));
        return {
          aiStatus: 'completed',
          provider: 'gemini',
          ...analysis,
        };
      } catch (error) {
        const reason = describeError(error);
        failures.push(`gemini: ${reason}`);
        this.logger?.warn(
          { provider: 'gemini', reason, state: this.geminiBreaker.getState() },
          'Gemini classification failed'
        );
      }
    } else {
      failures.push('gemini: not configured');
    }

    if (this.groqApiKey !== undefined) {
      try {
        const rawText = await this.groqBreaker.execute(() =>
          this.callGroq(this.groqApiKey ?? '', userPrompt)
        );
        const analysis = normalizeModelAnalysis(parseModelJson(rawText));
        return {
          aiStatus: 'completed',
          provider: 'groq',
          ...analysis,
        };
      } catch (error) {
        const reason = describeError(error);
        failures.push(`groq: ${reason}`);
        this.logger?.warn(
          { provider: 'groq', reason, state: this.groqBreaker.getState() },
          'Groq classification failed'
        );
      }
    } else {
      failures.push('groq: not configured');
    }

    return manualReviewResult(failures.join('; '));
  }

  private async callGemini(apiKey: string, userPrompt: string): Promise<string> {
    const url = `${GEMINI_API_BASE}/${encodeURIComponent(this.geminiModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const response = await this.fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: SYSTEM_PROMPT }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userPrompt }],
          },
        ],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
        },
      }),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`HTTP ${response.status}: ${detail.slice(0, 200)}`);
    }

    const parsed = GeminiResponseSchema.parse(await response.json());
    const text = parsed.candidates?.[0]?.content?.parts
      ?.map((part) => part.text ?? '')
      .join('')
      .trim();

    if (text === undefined || text.length === 0) {
      throw new Error('Gemini returned an empty response');
    }

    return text;
  }

  private async callGroq(apiKey: string, userPrompt: string): Promise<string> {
    const response = await this.fetchFn(GROQ_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.groqModel,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`HTTP ${response.status}: ${detail.slice(0, 200)}`);
    }

    const parsed = GroqResponseSchema.parse(await response.json());
    const content = parsed.choices?.[0]?.message?.content?.trim();

    if (content === undefined || content.length === 0) {
      throw new Error('Groq returned an empty response');
    }

    return content;
  }
}
