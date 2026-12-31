import { createClient } from '@supabase/supabase-js'

// Stage 0D FIX: fail loudly and clearly when the env vars are missing.
// Previously createClient(undefined, undefined) produced a cryptic
// "supabaseUrl is required" deep inside the SDK (or silently broken
// realtime), with no hint about which variable was missing.
const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  // Throwing here is intentional: without a configured backend the app
  // cannot work at all, and a clear message beats a stack trace.
  throw new Error(
    'Supabase is not configured. Define VITE_SUPABASE_URL and ' +
    'VITE_SUPABASE_ANON_KEY in your .env file (see env.example), then ' +
    'restart the dev server / rebuild.'
  )
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey)
