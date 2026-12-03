import type { NextRequest } from "next/server"
import { NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { readSessionUser } from "@/lib/supabase/session"
import { mergeColorScheme } from "@/lib/settings"
import { normalizeStoredTheme } from "@/lib/theme-colors"
import { DEFAULT_BODY_FONT_FAMILY, DEFAULT_HEADER_FONT_FAMILY } from "@/lib/fonts"
import type { FontFamilyId } from "@/lib/fonts"

export async function GET(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const user = await readSessionUser(supabase.auth)

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { data: settings, error } = await supabase
      .from("user_settings")
      .select("color_scheme, header_font_family, body_font_family, border_radius, graph_overlay")
      .eq("user_id", user.id)
      .single()

    if (error) {
      throw error
    }

    const headerFontFamily = (settings?.header_font_family as FontFamilyId | null) ?? DEFAULT_HEADER_FONT_FAMILY
    const bodyFontFamily = (settings?.body_font_family as FontFamilyId | null) ?? DEFAULT_BODY_FONT_FAMILY
    const stored = normalizeStoredTheme(settings?.color_scheme, settings?.border_radius)

    return NextResponse.json({
      theme: stored ? mergeColorScheme(stored) : null,
      header_font_family: headerFontFamily,
      body_font_family: bodyFontFamily,
    })
  } catch (error) {
    console.error("Error fetching settings:", error)
    return NextResponse.json({ error: "Failed to fetch settings" }, { status: 500 })
  }
}
