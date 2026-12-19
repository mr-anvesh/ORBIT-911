/**
 * Vapi + Twilio — Outbound Dispatch Calls
 *
 * Uses Vapi's Create Call API (POST https://api.vapi.ai/call) to place
 * AI-powered outbound calls to emergency services (police, fire, ambulance).
 *
 * Each call uses a transient assistant with an emergency dispatch persona
 * that relays the incident details, powered by Vapi's managed AI voice.
 *
 * Requires:
 *   VAPI_PRIVATE_KEY        — Server-side API key from https://dashboard.vapi.ai
 *   VAPI_PHONE_NUMBER_ID    — ID of your Twilio number imported into Vapi
 */

const VAPI_API = 'https://api.vapi.ai/call';

/**
 * Build the transient assistant config for the outbound dispatch call.
 * The assistant introduces itself, relays the emergency details, and
 * confirms receipt before ending the call.
 */
function buildAssistant(emergencyDetails) {
  const locationStr = emergencyDetails.location || 'Unknown location';

  return {
    model: {
      provider: 'google',
      model: 'gemini-3-flash-preview',
      messages: [
        {
          role: 'system',
          content:
            `You are an AI emergency dispatch operator. You are calling an emergency service (Police, Fire, or Medical) to report a verified incident.\n\n` +
            `IDENTIFY YOURSELF: "This is the ORBIT AI Emergency Dispatch System."\n\n` +
            `REPORT THE INCIDENT CLEARLY:\n` +
            `- Classification: ${emergencyDetails.classification}\n` +
            `- Severity: ${emergencyDetails.severity}\n` +
            `- Summary: ${emergencyDetails.summary}\n` +
            `- Location: ${locationStr}\n\n` +
            `INSTRUCTIONS:\n` +
            `1. Be brief and professional.\n` +
            `2. Once you have delivered the report, ASK for confirmation: "Do you have this information?"\n` +
            `3. If they ask questions, provide answers ONLY from the summary and details above.\n` +
            `4. Terminate the call once they confirm receipt.`,
        },
      ],
    },
    voice: {
      provider: '11labs',
      voiceId: 'sarah',
    },
    firstMessage:
      `This is the ORBIT AI Emergency Dispatch System with an emergency report. ` +
      `Incident: ${emergencyDetails.classification} with ${emergencyDetails.severity} severity. ` +
      `Details: ${emergencyDetails.summary}. ` +
      `Location: ${locationStr}. ` +
      `Please confirm you have received these details.`,
    firstMessageMode: 'assistant-speaks-first',
    endCallMessage:
      'Thank you for receiving this dispatch. The ORBIT system will follow up if additional information becomes available. Goodbye.',
    maxDurationSeconds: 120,
  };
}

/**
 * Place a single outbound call via Vapi's Create Call API.
 * The call uses the existing Twilio number (imported into Vapi)
 * and a transient AI assistant to relay emergency details.
 */
export async function placeDispatchCall(phoneNumber, emergencyDetails) {
  const isDemoMode = process.env.DEMO_MODE !== 'false';
  const vapiKey = process.env.VAPI_PRIVATE_KEY;
  const phoneNumberId = process.env.VAPI_PHONE_NUMBER_ID;

  if (isDemoMode || !vapiKey) {
    console.log(`[DEMO MODE] Would call ${phoneNumber} via Vapi AI`);
    console.log(`  Emergency: ${emergencyDetails.summary}`);
    console.log(`  Classification: ${emergencyDetails.classification}`);
    console.log(`  Severity: ${emergencyDetails.severity}`);
    console.log(`  Location: ${emergencyDetails.location || 'Unknown'}`);

    return {
      success: true,
      demo: true,
      sid: `DEMO_VAPI_${Date.now()}`,
      to: phoneNumber,
      message: `Demo call logged to ${phoneNumber}`,
      provider: 'vapi',
    };
  }

  if (!phoneNumberId) {
    throw new Error(
      'VAPI_PHONE_NUMBER_ID is not configured. ' +
        'Import your Twilio number into Vapi at https://dashboard.vapi.ai/phone-numbers ' +
        'and set the phone number ID in .env'
    );
  }

  const assistant = buildAssistant(emergencyDetails);

  try {
    const response = await fetch(VAPI_API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vapiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        assistant,
        phoneNumberId,
        customer: {
          number: phoneNumber,
        },
      }),
    });

    if (!response.ok) {
      const errBody = await response.text();
      throw new Error(`Vapi API error ${response.status}: ${errBody}`);
    }

    const data = await response.json();

    return {
      success: true,
      demo: false,
      sid: data.id || `VAPI_${Date.now()}`,
      to: phoneNumber,
      status: data.status || 'initiated',
      provider: 'vapi',
    };
  } catch (error) {
    console.error('[Vapi] Call error:', error);
    throw error;
  }
}

/**
 * Dispatch directly to responder units with explicit phone numbers.
 */
export async function dispatchResponderTargets(targets, emergencyDetails) {
  const results = [];

  for (const target of targets) {
    try {
      const result = await placeDispatchCall(target.phoneNumber, emergencyDetails);
      results.push({
        service: target.service,
        unit_id: target.unitId,
        number: target.phoneNumber,
        ...result,
      });
    } catch (error) {
      results.push({
        service: target.service,
        unit_id: target.unitId,
        number: target.phoneNumber,
        success: false,
        error: error.message,
      });
    }
  }

  return results;
}
