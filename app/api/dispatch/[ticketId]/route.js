import { getSupabaseAdmin } from '@/lib/supabase-server';
import { dispatchResponderTargets } from '@/lib/dispatch';
import { findNearestResponder, getRoute, reverseGeocode } from '@/lib/mappls';
import { NextResponse } from 'next/server';

async function getMemoryStore() {
  try {
    const mod = await import('@/app/api/vapi-webhook/route');
    return mod.memoryStore;
  } catch {
    return [];
  }
}

export async function POST(request, { params }) {
  try {
    const { ticketId } = await params;
    const body = await request.json();
    const supabase = getSupabaseAdmin();
    
    // Get the ticket
    let ticket;
    
    if (supabase) {
      const { data, error } = await supabase
        .from('tickets')
        .select('*')
        .eq('id', ticketId)
        .single();
      
      if (error) throw error;
      ticket = data;
    } else {
      const store = await getMemoryStore();
      ticket = store.find(t => t.id === ticketId);
    }
    
    if (!ticket) {
      return NextResponse.json({ error: 'Ticket not found' }, { status: 404 });
    }
    
    if (ticket.status !== 'approved') {
      return NextResponse.json(
        { error: 'Ticket must be approved before dispatch' },
        { status: 400 }
      );
    }
    
    // Determine services to dispatch
    const services = body.services || ticket.ai_recommended_dispatch || ['police'];
    
    // Build emergency details for the call
    const locationStr = ticket.caller_location 
      ? `Lat ${ticket.caller_location.lat}, Lng ${ticket.caller_location.lng}${ticket.caller_location.address ? `, ${ticket.caller_location.address}` : ''}`
      : 'Unknown location';
    
    const emergencyDetails = {
      classification: ticket.ai_classification,
      severity: ticket.ai_severity,
      summary: ticket.ai_summary,
      location: locationStr,
    };

    // ── Intelligent Nearest-Unit Dispatch via Mappls APIs ──────────
    let responderTargets = [];
    let dispatchRoutes = {};  // Store route data per service type
    let allResponders = [];

    if (supabase) {
      const { data: responders, error: responderError } = await supabase
        .from('responders')
        .select('unit_id, service_type, phone_number, location, status')
        .in('service_type', services)
        .in('status', ['on-duty']);

      if (responderError) {
        console.error('[Dispatch] Failed to fetch responders:', responderError);
      } else {
        allResponders = responders || [];
      }
    }

    // If we have the caller's location AND responders, use Mappls to find nearest
    const hasLocation = ticket.caller_location?.lat && ticket.caller_location?.lng;
    const hasMappls = process.env.MAPPLS_CLIENT_ID && process.env.MAPPLS_CLIENT_SECRET;

    if (hasLocation && hasMappls && allResponders.length > 0) {
      console.log(`[Dispatch] Using Mappls APIs for intelligent nearest-unit dispatch`);

      for (const serviceType of services) {
        try {
          const nearest = await findNearestResponder(
            ticket.caller_location,
            allResponders,
            serviceType,
            25000 // 25 km geofence radius
          );

          if (nearest && nearest.responder) {
            const r = nearest.responder;
            if (/^\+[1-9]\d{7,14}$/.test(r.phone_number || '')) {
              responderTargets.push({
                unitId: r.unit_id,
                service: r.service_type,
                phoneNumber: r.phone_number,
              });

              dispatchRoutes[serviceType] = {
                unit_id: r.unit_id,
                distance: nearest.distance,           // metres
                duration: nearest.duration,            // seconds
                eta_display: nearest.duration
                  ? `${Math.ceil(nearest.duration / 60)} min`
                  : null,
                route_geometry: nearest.route?.geometry || null,
              };

              console.log(
                `[Dispatch] Nearest ${serviceType}: ${r.unit_id} — ` +
                `ETA ${Math.ceil((nearest.duration || 0) / 60)} min, ` +
                `${((nearest.distance || 0) / 1000).toFixed(1)} km`
              );
            }
          }
        } catch (err) {
          console.error(`[Dispatch] Mappls nearest-unit error for ${serviceType}:`, err.message);
        }
      }
    }

    // Fallback: if Mappls didn't find units, use the responder numbers currently registered in the system
    if (responderTargets.length === 0 && allResponders.length > 0) {
      console.log('[Dispatch] Falling back to direct responder selection');
      responderTargets = allResponders
        .filter(r => /^\+[1-9]\d{7,14}$/.test(r.phone_number || ''))
        .map(r => ({
          unitId: r.unit_id,
          service: r.service_type,
          phoneNumber: r.phone_number,
        }));
    }

    if (responderTargets.length === 0) {
      return NextResponse.json(
        {
          error: 'No dispatchable responder units are available',
          details: 'At least one on-duty responder with a valid phone number is required before dispatch.',
        },
        { status: 400 }
      );
    }

    // Final source-of-truth phone resolution from responders table before placing calls.
    if (supabase) {
      const targetUnitIds = responderTargets.map((target) => target.unitId).filter(Boolean);
      if (targetUnitIds.length > 0) {
        const { data: phoneRows, error: phoneLookupError } = await supabase
          .from('responders')
          .select('unit_id, phone_number')
          .in('unit_id', targetUnitIds);

        if (phoneLookupError) {
          console.error('[Dispatch] Failed final phone lookup from responders table:', phoneLookupError);
        } else {
          const phoneByUnit = new Map((phoneRows || []).map((row) => [row.unit_id, row.phone_number]));
          responderTargets = responderTargets
            .map((target) => ({
              ...target,
              phoneNumber: phoneByUnit.get(target.unitId) || target.phoneNumber,
            }))
            .filter((target) => /^\+[1-9]\d{7,14}$/.test(target.phoneNumber || ''));
        }
      }
    }

    if (responderTargets.length === 0) {
      return NextResponse.json(
        {
          error: 'No dispatchable responder units are available',
          details: 'Responder phone numbers are missing or invalid in the responders table.',
        },
        { status: 400 }
      );
    }

    console.log(`[Dispatch] Dispatching services for ticket ${ticketId}:`, services);
    const results = await dispatchResponderTargets(responderTargets, emergencyDetails);

    // Enrich results with route data
    const enrichedResults = results.map(r => ({
      ...r,
      route_info: dispatchRoutes[r.service] || null,
    }));

    // Update responder status to 'dispatched'
    if (supabase && responderTargets.length > 0) {
      for (const target of responderTargets) {
        await supabase
          .from('responders')
          .update({ status: 'dispatched' })
          .eq('unit_id', target.unitId);
      }
    }
    
    // Update ticket
    const updatedAt = new Date().toISOString();

    if (supabase) {
      // 1) Always persist the core state transition first.
      const { error: statusError } = await supabase
        .from('tickets')
        .update({
          status: 'dispatched',
          updated_at: updatedAt,
        })
        .eq('id', ticketId);

      if (statusError) {
        throw new Error(`Failed to persist dispatched status: ${statusError.message}`);
      }

      // 2) Persist dispatch log metadata.
      const { error: logError } = await supabase
        .from('tickets')
        .update({
          dispatch_log: enrichedResults,
          updated_at: updatedAt,
        })
        .eq('id', ticketId);

      if (logError) {
        console.warn('[Dispatch] dispatch_log update failed:', logError.message);
      }

      // 3) Persist route metadata best-effort (older schemas may not have dispatch_routes).
      const { error: routesError } = await supabase
        .from('tickets')
        .update({
          dispatch_routes: dispatchRoutes,
          updated_at: updatedAt,
        })
        .eq('id', ticketId);

      if (routesError) {
        console.warn('[Dispatch] dispatch_routes update skipped:', routesError.message);
      }
    } else {
      const updates = {
        status: 'dispatched',
        dispatch_log: enrichedResults,
        dispatch_routes: dispatchRoutes,
        updated_at: updatedAt,
      };
      const store = await getMemoryStore();
      const index = store.findIndex(t => t.id === ticketId);
      if (index !== -1) {
        store[index] = { ...store[index], ...updates };
      }
    }
    
    return NextResponse.json({ 
      success: true, 
      dispatched: services, 
      results: enrichedResults,
      routes: dispatchRoutes,
    });
    
  } catch (error) {
    console.error('[Dispatch API] Error:', error);
    return NextResponse.json(
      { error: 'Dispatch failed', details: error.message },
      { status: 500 }
    );
  }
}
