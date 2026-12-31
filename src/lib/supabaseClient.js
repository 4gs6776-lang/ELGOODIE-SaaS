import { createClient } from '@supabase/supabase-js'

// Fail loudly and clearly when the env vars are missing.
const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Supabase is not configured. Define VITE_SUPABASE_URL and ' +
    'VITE_SUPABASE_ANON_KEY in your .env file (see env.example), then ' +
    'restart the dev server / rebuild.'
  )
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey)
