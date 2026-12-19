import { getSupabaseAdmin } from '@/lib/supabase-server';
import { analyzeEmergency } from '@/lib/gemini';
import { reverseGeocode, geocode } from '@/lib/mappls';
import { NextResponse } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

// In-memory store for demo mode (when Supabase is not configured)
const memoryStore = [];

export async function POST(request) {
  try {
    const body = await request.json();
    
    // Extract data from VAPI webhook payload
    // VAPI sends different webhook events — we care about "end-of-call-report"
    const {
      message,
      call,
      transcript: directTranscript,
      caller_location,
    } = body;

    let transcript = '';
    let callerPhone = '';
    let callId = '';
    let location = caller_location || null;

    // Handle VAPI end-of-call-report format
    if (message?.type === 'end-of-call-report' || body.type === 'end-of-call-report') {
      const report = message || body;
      transcript = report.artifact?.transcript || report.transcript || '';
      callerPhone = report.call?.customer?.number || report.customer?.number || 'Web Caller';
      callId = report.call?.id || report.callId || uuidv4();
    } else {
      // Fallback for direct/manual submissions
      transcript = directTranscript || body.artifact?.transcript || body.summary || 'No transcript available';
      callerPhone = body.caller_phone || body.phone || 'Web Caller';
      callId = body.call_id || uuidv4();
    }

    if (!transcript || transcript === 'No transcript available') {
      return NextResponse.json(
        { error: 'No transcript provided' },
        { status: 400 }
      );
    }

    // Create ticket
    const ticketId = uuidv4();
    const now = new Date().toISOString();
    
    const ticketData = {
      id: ticketId,
      caller_phone: callerPhone,
      caller_location: location,
      transcript: transcript,
      status: 'new',
      created_at: now,
      updated_at: now,
      call_id: callId,
    };

    // ── Mappls: Enrich location data ─────────────────────────────
    const hasMappls = process.env.MAPPLS_CLIENT_ID && process.env.MAPPLS_CLIENT_SECRET;

    if (hasMappls) {
      // If we have coordinates but no address, reverse geocode
      if (location?.lat && location?.lng && !location?.address) {
        try {
          const geoResult = await reverseGeocode(location.lat, location.lng);
          if (geoResult.formatted_address) {
            ticketData.caller_location = {
              ...location,
              address: geoResult.formatted_address,
              area: geoResult.area,
              city: geoResult.city,
              state: geoResult.state,
              pincode: geoResult.pincode,
            };
            console.log(`[Webhook] Reverse geocoded: ${geoResult.formatted_address}`);
          }
        } catch (err) {
          console.warn('[Webhook] Reverse geocode failed:', err.message);
        }
      }

      // If transcript mentions a location but we have no GPS, try geocoding it
      if (!location?.lat && !location?.lng) {
        try {
          // Extract location hints from the transcript
          const locationHints = extractLocationFromTranscript(transcript);
          if (locationHints) {
            const geoResult = await geocode(locationHints);
            if (geoResult.lat && geoResult.lng) {
              ticketData.caller_location = {
                lat: geoResult.lat,
                lng: geoResult.lng,
                address: geoResult.formatted_address || locationHints,
                source: 'geocoded_from_transcript',
              };
              console.log(`[Webhook] Geocoded from transcript: ${locationHints} → ${geoResult.lat}, ${geoResult.lng}`);
            }
          }
        } catch (err) {
          console.warn('[Webhook] Transcript geocode failed:', err.message);
        }
      }
    }

    // Analyze with Gemini AI
    console.log(`[VAPI Webhook] Analyzing emergency for ticket ${ticketId}...`);
    const analysis = await analyzeEmergency(transcript, ticketData.caller_location);
    
    const enrichedTicket = {
      ...ticketData,
      ai_classification: analysis.classification,
      ai_severity: analysis.severity,
      ai_summary: analysis.summary,
      ai_recommended_dispatch: analysis.recommendedDispatch,
      ai_notes: analysis.notes,
      status: 'ai_analyzed',
    };

    // Save to Supabase or memory
    const supabase = getSupabaseAdmin();
    
    if (supabase) {
      const { data, error } = await supabase
        .from('tickets')
        .insert([enrichedTicket])
        .select()
        .single();
      
      if (error) {
        console.error('Supabase insert error:', error);
        throw error;
      }
      
      console.log(`[VAPI Webhook] Ticket ${ticketId} created and analyzed.`);
      return NextResponse.json({ success: true, ticket: data });
    } else {
      // Demo mode: store in memory
      memoryStore.push(enrichedTicket);
      console.log(`[VAPI Webhook] Ticket ${ticketId} created in memory (demo mode).`);
      return NextResponse.json({ success: true, ticket: enrichedTicket });
    }
    
  } catch (error) {
    console.error('[VAPI Webhook] Error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}

/**
 * Attempt to extract a location string from the transcript.
 * Looks for common patterns like "on X Street", "at X Road", etc.
 */
function extractLocationFromTranscript(transcript) {
  if (!transcript) return null;

  // Common location patterns in emergency calls
  const patterns = [
    /(?:on|at|near|by)\s+([A-Z][A-Za-z\s]+(?:Street|St|Road|Rd|Avenue|Ave|Boulevard|Blvd|Lane|Ln|Drive|Dr|Highway|Hwy|Circle|Cir|Place|Pl|Way|Court|Ct|Nagar|Colony|Marg|Chowk|Bazaar|Market|Block|Sector))/gi,
    /(?:location|address|place)[:\s]+([A-Z][A-Za-z0-9\s,]+)/gi,
    /(?:i'?m\s+(?:at|on|near))\s+([A-Z][A-Za-z0-9\s,]+)/gi,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(transcript);
    if (match && match[1] && match[1].trim().length > 3) {
      return match[1].trim();
    }
  }

  return null;
}

// Export memory store for demo mode access
export { memoryStore };
