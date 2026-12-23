import { createClient } from '@supabase/supabase-js'

// These values come from your React project's .env.local file.
// Example:
// VITE_SUPABASE_URL=https://your-project.supabase.co
// VITE_SUPABASE_ANON_KEY=your-publishable-key
const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

export const hasSupabaseConfig = Boolean(
  supabaseUrl && supabaseAnonKey,
)

if (!hasSupabaseConfig) {
  console.warn('Missing Supabase environment variables. Add them to .env.local before starting the app.')
}

// [HOW] API key in the website: this key is public by design. What a login can see or change is decided in the database by Row Level Security (RLS).
export const supabase = createClient(
  supabaseUrl ?? 'https://invalid.local',
  supabaseAnonKey ?? 'missing-anon-key',
)
