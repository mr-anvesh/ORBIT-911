import { getSupabaseAdmin } from '@/lib/supabase-server';
import { NextResponse } from 'next/server';

// Fallback in-memory store for demo mode
let responderStore = [];

async function getMemoryTicketStore() {
  try {
    const mod = await import('@/app/api/vapi-webhook/route');
    return mod.memoryStore || [];
  } catch {
    return [];
  }
}

function hasActiveDispatchForUnit(tickets, unitId) {
  return (tickets || []).some(
    (ticket) =>
      ticket?.status === 'dispatched' &&
      Array.isArray(ticket?.dispatch_log) &&
      ticket.dispatch_log.some((entry) => entry?.unit_id === unitId)
  );
}

export async function GET() {
  try {
    const supabase = getSupabaseAdmin();

    if (supabase) {
      const { data, error } = await supabase
        .from('responders')
        .select('*')
        .order('unit_id', { ascending: true });

      if (error) throw error;
      return NextResponse.json({ responders: data || [] });
    } else {
      // Demo mode
      return NextResponse.json({ responders: responderStore });
    }
  } catch (error) {
    console.error('[Responders API] GET Error:', error);
    return NextResponse.json({ error: 'Failed to fetch responders' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    const { unit_id, service_type, phone_number, location, status } = body;

    if (!unit_id) {
      return NextResponse.json({ error: 'unit_id is required' }, { status: 400 });
    }

    const normalizedPhone = typeof phone_number === 'string'
      ? (phone_number.startsWith('+')
          ? `+${phone_number.slice(1).replace(/\D/g, '')}`
          : `+${phone_number.replace(/\D/g, '')}`)
      : null;

    if (status === 'on-duty' && !/^\+[1-9]\d{7,14}$/.test(normalizedPhone || '')) {
      return NextResponse.json(
        { error: 'A valid phone_number in E.164 format is required when status is on-duty' },
        { status: 400 }
      );
    }

    const supabase = getSupabaseAdmin();
    const now = new Date().toISOString();

    let resolvedStatus = status;

    const responderData = {
      unit_id,
      service_type,
      phone_number: normalizedPhone,
      location,
      status: resolvedStatus,
      last_ping: now,
      updated_at: now,
    };

    if (supabase) {
      // Preserve dispatched state during GPS heartbeats only while the unit is still assigned to an active incident.
      if (status === 'on-duty') {
        const { data: existingResponder } = await supabase
          .from('responders')
          .select('status')
          .eq('unit_id', unit_id)
          .maybeSingle();

        let hasActiveDispatch = false;
        if (existingResponder?.status === 'dispatched') {
          const { data: activeTickets } = await supabase
            .from('tickets')
            .select('dispatch_log')
            .eq('status', 'dispatched');

          hasActiveDispatch = hasActiveDispatchForUnit(activeTickets || [], unit_id);
        }

        if (hasActiveDispatch) {
          resolvedStatus = 'dispatched';
          responderData.status = resolvedStatus;
        }
      }

      // Upsert based on unit_id
      const { data, error } = await supabase
        .from('responders')
        .upsert(responderData, { onConflict: 'unit_id' })
        .select()
        .single();

      if (error) throw error;
      return NextResponse.json({ success: true, responder: data });
    } else {
      // Demo mode: update memory store
      const index = responderStore.findIndex(r => r.unit_id === unit_id);

      if (status === 'on-duty' && index > -1 && responderStore[index]?.status === 'dispatched') {
        const ticketStore = await getMemoryTicketStore();
        const hasActiveDispatch = hasActiveDispatchForUnit(ticketStore, unit_id);
        if (hasActiveDispatch) {
          resolvedStatus = 'dispatched';
          responderData.status = resolvedStatus;
        }
      }

      if (index > -1) {
        responderStore[index] = { ...responderStore[index], ...responderData };
      } else {
        responderStore.push({ id: crypto.randomUUID(), ...responderData });
      }
      return NextResponse.json({ success: true, responder: responderData });
    }
  } catch (error) {
    console.error('[Responders API] POST Error:', error);
    return NextResponse.json({ error: 'Failed to update responder' }, { status: 500 });
  }
}
