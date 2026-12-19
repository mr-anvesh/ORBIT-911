import { GoogleGenerativeAI } from '@google/generative-ai';

const SYSTEM_PROMPT = `You are an AI emergency dispatch classifier. Analyze the 911 call transcript and provide a structured classification.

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

const GROQ_API = 'https://api.groq.com/openai/v1/chat/completions';

const FALLBACK_ANALYSIS = {
  classification: 'multiple',
  severity: 'high',
  summary: 'AI analysis failed. Manual review required.',
  recommendedDispatch: ['police', 'ambulance'],
  estimatedResponseNeeded: 'urgent',
  notes: 'Fallback analysis generated due to provider unavailability.',
};

function normalizeAnalysis(rawAnalysis) {
  const analysis = { ...(rawAnalysis || {}) };

  const validClassifications = ['police', 'ambulance', 'fire', 'multiple'];
  const validSeverities = ['critical', 'high', 'medium', 'low'];
  const validDispatchServices = ['police', 'ambulance', 'fire'];

  if (!validClassifications.includes(analysis.classification)) {
    analysis.classification = 'multiple';
  }

  if (!validSeverities.includes(analysis.severity)) {
    analysis.severity = 'medium';
  }

  if (
    !Array.isArray(analysis.recommendedDispatch) ||
    analysis.recommendedDispatch.length === 0
  ) {
    analysis.recommendedDispatch = [
      analysis.classification === 'multiple'
        ? 'police'
        : analysis.classification,
    ];
  } else {
    analysis.recommendedDispatch = analysis.recommendedDispatch.filter((service) =>
      validDispatchServices.includes(service)
    );
    if (analysis.recommendedDispatch.length === 0) {
      analysis.recommendedDispatch = ['police'];
    }
  }

  if (!analysis.summary || typeof analysis.summary !== 'string') {
    analysis.summary = FALLBACK_ANALYSIS.summary;
  }

  if (!analysis.estimatedResponseNeeded || typeof analysis.estimatedResponseNeeded !== 'string') {
    analysis.estimatedResponseNeeded = 'urgent';
  }

  if (!analysis.notes || typeof analysis.notes !== 'string') {
    analysis.notes = '';
  }

  return analysis;
}

function parseModelJson(text) {
  const jsonStr = String(text || '')
    .replace(/^```json?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim();

  return JSON.parse(jsonStr);
}

/**
 * Retry wrapper for Gemini API — handles 429 rate limits with exponential backoff.
 */
async function callGeminiWithRetry(model, prompt, maxRetries = 3) {
  let lastError;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const result = await model.generateContent(prompt);
      return result.response.text().trim();
    } catch (error) {
      lastError = error;

      const isRateLimit =
        error?.status === 429 ||
        error?.statusCode === 429 ||
        String(error?.message || '').includes('429') ||
        String(error?.message || '').toLowerCase().includes('resource_exhausted') ||
        String(error?.message || '').toLowerCase().includes('rate limit') ||
        String(error?.message || '').toLowerCase().includes('quota');

      if (isRateLimit && attempt < maxRetries) {
        const waitMs = Math.pow(2, attempt) * 1000; // 2s, 4s, 8s
        console.warn(
          `[Gemini] Rate limited (attempt ${attempt}/${maxRetries}). Retrying in ${waitMs}ms...`
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      console.error(`[Gemini] Error on attempt ${attempt}:`, error.message);
      break;
    }
  }

  throw lastError;
}

async function callGroqWithRetry(prompt, maxRetries = 3) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error('GROQ_API_KEY is not configured');
  }

  const model = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
  let lastError;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(GROQ_API, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: prompt },
          ],
        }),
      });

      if (!response.ok) {
        const detail = await response.text();
        throw new Error(`Groq API error ${response.status}: ${detail}`);
      }

      const payload = await response.json();
      const content = payload?.choices?.[0]?.message?.content;

      if (!content) {
        throw new Error('Groq returned an empty response');
      }

      return content.trim();
    } catch (error) {
      lastError = error;
      const isRetryable =
        String(error?.message || '').includes('429') ||
        String(error?.message || '').toLowerCase().includes('rate') ||
        String(error?.message || '').toLowerCase().includes('timeout') ||
        String(error?.message || '').toLowerCase().includes('temporar');

      if (isRetryable && attempt < maxRetries) {
        const waitMs = Math.pow(2, attempt) * 1000;
        console.warn(
          `[Groq] Transient error (attempt ${attempt}/${maxRetries}). Retrying in ${waitMs}ms...`
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      console.error(`[Groq] Error on attempt ${attempt}:`, error.message);
      break;
    }
  }

  throw lastError;
}

export async function analyzeEmergency(transcript, location) {
  const geminiApiKey = process.env.GEMINI_API_KEY;
  const groqApiKey = process.env.GROQ_API_KEY;

  if (!geminiApiKey && !groqApiKey) {
    console.warn('No AI provider API key configured. Returning mock analysis.');
    return {
      classification: 'police',
      severity: 'medium',
      summary:
        'Demo: Emergency call received. AI analysis unavailable — configure GEMINI_API_KEY or GROQ_API_KEY.',
      recommendedDispatch: ['police'],
      estimatedResponseNeeded: 'standard',
      notes:
        'This is a placeholder analysis. Configure GEMINI_API_KEY and/or GROQ_API_KEY for real AI classification.',
    };
  }

  const locationStr = location
    ? `Caller location: Latitude ${location.lat}, Longitude ${location.lng}${
        location.address ? `, Address: ${location.address}` : ''
      }`
    : 'Caller location: Unknown';

  const prompt = `${locationStr}

911 Call Transcript:
"""
${transcript}
"""

Provide your JSON classification:`;

  if (geminiApiKey) {
    try {
      const genAI = new GoogleGenerativeAI(geminiApiKey);
      const model = genAI.getGenerativeModel({ model: 'gemini-3-flash-preview' });
      const text = await callGeminiWithRetry(model, `${SYSTEM_PROMPT}\n\n${prompt}`);
      return normalizeAnalysis(parseModelJson(text));
    } catch (error) {
      console.error('Gemini analysis error:', error.message);
      if (!groqApiKey) {
        return {
          ...FALLBACK_ANALYSIS,
          notes: `Gemini unavailable and Groq not configured: ${error.message}`,
        };
      }
      console.warn('Falling back to Groq for emergency analysis...');
    }
  }

  if (groqApiKey) {
    try {
      const text = await callGroqWithRetry(prompt);
      return normalizeAnalysis(parseModelJson(text));
    } catch (error) {
      console.error('Groq analysis error:', error.message);
      return {
        ...FALLBACK_ANALYSIS,
        notes: `Gemini/Groq analysis failed: ${error.message}`,
      };
    }
  }

  return FALLBACK_ANALYSIS;
}
