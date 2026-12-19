import { getSupabaseAdmin } from '@/lib/supabase-server';
import { NextResponse } from 'next/server';

async function getMemoryStore() {
  try {
    const mod = await import('@/app/api/vapi-webhook/route');
    return mod.memoryStore;
  } catch {
    return [];
  }
}

export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const supabase = getSupabaseAdmin();
    
    if (supabase) {
      const { data, error } = await supabase
        .from('tickets')
        .select('*')
        .eq('id', id)
        .single();
      
      if (error) throw error;
      if (!data) {
        return NextResponse.json({ error: 'Ticket not found' }, { status: 404 });
      }
      
      return NextResponse.json({ ticket: data });
    } else {
      const store = await getMemoryStore();
      const ticket = store.find(t => t.id === id);
      if (!ticket) {
        return NextResponse.json({ error: 'Ticket not found' }, { status: 404 });
      }
      return NextResponse.json({ ticket });
    }
  } catch (error) {
    console.error('[Ticket API] GET Error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const supabase = getSupabaseAdmin();
    
    const updates = {
      ...body,
      updated_at: new Date().toISOString(),
    };
    
    if (supabase) {
      const { data, error } = await supabase
        .from('tickets')
        .update(updates)
        .eq('id', id)
        .select()
        .single();
      
      if (error) throw error;
      return NextResponse.json({ ticket: data });
    } else {
      const store = await getMemoryStore();
      const index = store.findIndex(t => t.id === id);
      if (index === -1) {
        return NextResponse.json({ error: 'Ticket not found' }, { status: 404 });
      }
      store[index] = { ...store[index], ...updates };
      return NextResponse.json({ ticket: store[index] });
    }
  } catch (error) {
    console.error('[Ticket API] PATCH Error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
