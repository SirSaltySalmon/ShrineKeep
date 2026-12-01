-- Supabase SQL editor snippet "Public wishlist RLS policies" (2026-02-13), copied from project laqupmdzmpyyvoyypsiz
-- Migration: Add RLS policies for public wishlist items access
-- This allows unauthenticated users to view wishlist items and photos when the wishlist is public

-- Policy for items table: Allow public access to wishlist items when user has public wishlist enabled
CREATE POLICY "Public can view wishlist items for public wishlists"
  ON public.items FOR SELECT
  USING (
    is_wishlist = true AND
    EXISTS (
      SELECT 1 FROM public.user_settings
      WHERE user_settings.user_id = items.user_id
      AND user_settings.wishlist_is_public = true
      AND user_settings.wishlist_share_token IS NOT NULL
    )
  );

-- Policy for photos table: Allow public access to photos of wishlist items when user has public wishlist enabled
CREATE POLICY "Public can view photos for wishlist items in public wishlists"
  ON public.photos FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.items
      WHERE items.id = photos.item_id
      AND items.is_wishlist = true
      AND EXISTS (
        SELECT 1 FROM public.user_settings
        WHERE user_settings.user_id = items.user_id
        AND user_settings.wishlist_is_public = true
        AND user_settings.wishlist_share_token IS NOT NULL
      )
    )
  );
