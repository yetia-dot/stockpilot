/* StockPilot : invite-employee
 *
 * The owner invites an employee by email. Supabase sends the invitation; the
 * employee clicks it and chooses their own password in the app. No temporary
 * password is ever generated, stored, emailed or shown.
 *
 * WHY THIS NEEDS TO BE A SERVER FUNCTION
 *   Creating an auth user requires the service-role key, which must never
 *   reach a browser. This function is the only place it is used, it runs on
 *   Supabase's servers, and it re-checks on the server that the caller really
 *   is the owner before doing anything.
 *
 * AUTHORISATION (do not simplify this)
 *   1. The request must carry the caller's own access token.
 *   2. The token is verified by Supabase (getUser), so it cannot be forged.
 *   3. The caller's profile is read with the CALLER's token, under RLS, and
 *      must have is_owner = true. The service-role client is used only after
 *      that check passes, and only to create the user.
 *
 * ENVIRONMENT
 *   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY are injected
 *   by Supabase automatically - you do not set them.
 *   APP_URL must be set by you, to the deployed app address, e.g.
 *     supabase secrets set APP_URL=https://your-site.netlify.app
 *   The invitation link always returns to APP_URL. It is deliberately NOT
 *   taken from the request, so this function cannot be turned into an open
 *   redirect.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const APP_URL = Deno.env.get('APP_URL') ?? '';

const cors = {
  'Access-Control-Allow-Origin': APP_URL || '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  if (!APP_URL) {
    return json({ error: 'APP_URL is not configured on the server. See DEPLOYMENT.md.' }, 500);
  }

  // ---- 1. who is calling? ------------------------------------------
  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) return json({ error: 'Sign in first' }, 401);

  // A client bound to the CALLER's token: every query it runs is subject to
  // that user's RLS, exactly as if the browser had run it.
  const asCaller = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: userData, error: userErr } = await asCaller.auth.getUser();
  if (userErr || !userData?.user) return json({ error: 'Your session is not valid' }, 401);

  // ---- 2. is the caller the owner? ---------------------------------
  const { data: me, error: meErr } = await asCaller
    .from('profiles')
    .select('id, is_owner, is_active')
    .eq('id', userData.user.id)
    .maybeSingle();

  if (meErr) return json({ error: 'Could not read your profile' }, 500);
  if (!me || !me.is_owner || !me.is_active) {
    return json({ error: 'Only the owner can invite employees' }, 403);
  }

  // ---- 3. validate input -------------------------------------------
  let body: { email?: string; full_name?: string; action?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Expected a JSON body' }, 400);
  }

  const email = String(body.email ?? '').trim().toLowerCase();
  const fullName = String(body.full_name ?? '').trim().slice(0, 120);
  const action = body.action === 'resend' ? 'resend' : 'invite';

  // Deliberately simple and strict. Not a full RFC validator.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) {
    return json({ error: 'Enter a valid email address' }, 400);
  }
  if (email === userData.user.email?.toLowerCase()) {
    return json({ error: 'That is your own address' }, 400);
  }

  // ---- 4. create / re-invite, with the service role ----------------
  const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: invited, error: inviteErr } = await admin.auth.admin.inviteUserByEmail(email, {
    data: { full_name: fullName },
    // Always APP_URL, never a value from the request, so this function
    // cannot be turned into an open redirect. Supabase appends its own
    // #type=invite fragment, which app.js reads to show the password screen.
    redirectTo: APP_URL.replace(/\/+$/, ''),
  });

  if (inviteErr) {
    const msg = String(inviteErr.message ?? '');
    const status = (inviteErr as { status?: number }).status ?? 400;

    if (/already been registered|already exists|already registered/i.test(msg)) {
      return json({
        error: 'That email already has an account. Find them in the employee list below.',
        code: 'ALREADY_EXISTS',
      }, 409);
    }
    if (status === 429 || /rate limit|too many/i.test(msg)) {
      return json({
        error: 'Supabase\'s email limit was reached. Wait an hour and try again, or set up your own SMTP sender. See DEPLOYMENT.md.',
        code: 'RATE_LIMITED',
      }, 429);
    }
    if (/smtp|sending|mail/i.test(msg)) {
      return json({
        error: 'The invitation email could not be sent. Check the SMTP settings in DEPLOYMENT.md.',
        code: 'EMAIL_FAILED',
      }, 502);
    }
    return json({ error: msg || 'The invitation failed', code: 'UNKNOWN' }, status);
  }

  // The on_auth_user_created trigger has already made an INACTIVE profile
  // with no permissions. The owner grants access from the Employees screen.
  return json({
    ok: true,
    action,
    user_id: invited?.user?.id ?? null,
    email,
    message: `Invitation sent to ${email}. They start with no access until you activate them.`,
  });
});
