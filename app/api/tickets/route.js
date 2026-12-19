import { getSupabaseAdmin } from '@/lib/supabase-server';
import { NextResponse } from 'next/server';

// Shared in-memory store (for demo mode when Supabase is not configured)
let memoryStore = null;

async function getMemoryStore() {
  if (!memoryStore) {
    try {
      const mod = await import('@/app/api/vapi-webhook/route');
      memoryStore = mod.memoryStore;
    } catch {
      memoryStore = [];
    }
  }
  return memoryStore;
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    
    const supabase = getSupabaseAdmin();
    
    if (supabase) {
      let query = supabase
        .from('tickets')
        .select('*')
        .order('created_at', { ascending: false });
      
      if (status && status !== 'all') {
        query = query.eq('status', status);
      }
      
      const { data, error } = await query;
      
      if (error) throw error;
      
      return NextResponse.json({ tickets: data || [] });
    } else {
      // Demo mode: return from memory
      const store = await getMemoryStore();
      let tickets = [...store].reverse();
      
      if (status && status !== 'all') {
        tickets = tickets.filter(t => t.status === status);
      }
      
      return NextResponse.json({ tickets });
    }
  } catch (error) {
    console.error('[Tickets API] Error:', error);
    return NextResponse.json(
      { error: 'Failed to fetch tickets', details: error.message },
      { status: 500 }
    );
  }
}
