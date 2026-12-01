-- Supabase SQL editor snippet "User Preferences and Wishlist Settings" (2026-02-13), copied from project laqupmdzmpyyvoyypsiz
-- Migration: Add user_settings table for user preferences and customization
-- Run this migration if upgrading an existing ShrineKeep installation
-- New installations will have this table created automatically via schema.sql

-- User Settings table
CREATE TABLE IF NOT EXISTS public.user_settings (
  user_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  color_scheme JSONB,
  wishlist_is_public BOOLEAN DEFAULT false NOT NULL,
  wishlist_share_token TEXT UNIQUE,
  wishlist_apply_colors BOOLEAN DEFAULT false NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT TIMEZONE('utc', NOW()) NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT TIMEZONE('utc', NOW()) NOT NULL
);

-- Index for share token lookups
CREATE INDEX IF NOT EXISTS idx_user_settings_share_token ON public.user_settings(wishlist_share_token);

-- Enable RLS
ALTER TABLE public.user_settings ENABLE ROW LEVEL SECURITY;

-- RLS Policies
CREATE POLICY "Users can view own settings"
  ON public.user_settings FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can update own settings"
  ON public.user_settings FOR UPDATE
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own settings"
  ON public.user_settings FOR INSERT
  WITH CHECK (auth.uid() = user_id);

-- Public wishlist access policy (for viewing public wishlists by token)
CREATE POLICY "Public can view settings for public wishlists"
  ON public.user_settings FOR SELECT
  USING (
    wishlist_is_public = true AND
    wishlist_share_token IS NOT NULL
  );

-- Trigger for updated_at timestamp
CREATE TRIGGER update_user_settings_updated_at BEFORE UPDATE ON public.user_settings
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
