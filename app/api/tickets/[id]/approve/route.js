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

export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const supabase = getSupabaseAdmin();
    
    const updates = {
      status: 'approved',
      admin_notes: body.notes || 'Approved by admin',
      updated_at: new Date().toISOString(),
      // Persist admin-edited dispatch selection if provided
      ...(body.dispatch_services && { ai_recommended_dispatch: body.dispatch_services }),
    };
    
    if (supabase) {
      const { data, error } = await supabase
        .from('tickets')
        .update(updates)
        .eq('id', id)
        .select()
        .single();
      
      if (error) throw error;
      return NextResponse.json({ success: true, ticket: data });
    } else {
      const store = await getMemoryStore();
      const index = store.findIndex(t => t.id === id);
      if (index === -1) {
        return NextResponse.json({ error: 'Ticket not found' }, { status: 404 });
      }
      store[index] = { ...store[index], ...updates };
      return NextResponse.json({ success: true, ticket: store[index] });
    }
  } catch (error) {
    console.error('[Approve API] Error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
