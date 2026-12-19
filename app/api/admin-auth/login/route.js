import { NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-server';
import {
  ADMIN_SESSION_COOKIE,
  createAdminSession,
  getAdminSessionCookieOptions,
} from '@/lib/admin-auth';

const TABLE_CANDIDATES = [
  process.env.ADMIN_AUTH_TABLE,
  'admin_credentials',
  'admins',
  'admin_users',
].filter(Boolean);

const EMAIL_COLUMNS = [
  process.env.ADMIN_EMAIL_COLUMN,
  'email',
  'admin_email',
].filter(Boolean);

const PASSWORD_COLUMNS = [
  process.env.ADMIN_PASSWORD_COLUMN,
  'password',
  'admin_password',
].filter(Boolean);

function isSchemaError(message = '') {
  const lower = message.toLowerCase();
  return (
    lower.includes('does not exist') ||
    lower.includes('could not find') ||
    lower.includes('relation') ||
    lower.includes('column')
  );
}

async function findAdminRecord(supabase, email) {
  for (const table of TABLE_CANDIDATES) {
    for (const emailCol of EMAIL_COLUMNS) {
      const { data, error } = await supabase
        .from(table)
        .select('*')
        .eq(emailCol, email)
        .limit(1)
        .maybeSingle();

      if (error) {
        if (isSchemaError(error.message)) {
          continue;
        }
        throw error;
      }

      if (data) {
        return data;
      }
    }
  }

  return null;
}

function passwordMatches(record, password) {
  for (const passwordCol of PASSWORD_COLUMNS) {
    if (typeof record?.[passwordCol] === 'string' && record[passwordCol] === password) {
      return true;
    }
  }
  return false;
}

export async function POST(request) {
  try {
    const body = await request.json();
    const email = String(body?.email || '').trim().toLowerCase();
    const password = String(body?.password || '');

    if (!email || !password) {
      return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
    }

    const supabase = getSupabaseAdmin();
    if (!supabase) {
      return NextResponse.json({ error: 'Admin auth is not configured' }, { status: 500 });
    }

    const adminRecord = await findAdminRecord(supabase, email);
    if (!adminRecord || !passwordMatches(adminRecord, password)) {
      return NextResponse.json({ error: 'Invalid admin credentials' }, { status: 401 });
    }

    const token = createAdminSession(email);
    const response = NextResponse.json({ success: true });
    response.cookies.set(ADMIN_SESSION_COOKIE, token, getAdminSessionCookieOptions());
    return response;
  } catch (error) {
    console.error('[Admin Auth] Login error:', error);
    return NextResponse.json({ error: 'Admin login failed' }, { status: 500 });
  }
}
