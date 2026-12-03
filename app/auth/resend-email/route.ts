import { NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabase/server"
import { type AuthEmailResponse, isRateLimitError } from "@/lib/auth-utils"

export type ResendEmailResponse = AuthEmailResponse

export async function POST(request: Request): Promise<NextResponse<AuthEmailResponse>> {
  try {
    const body = await request.json().catch(() => ({}))
    const emailFromBody = typeof body?.email === "string" ? body.email.trim() : null

    const supabase = await createSupabaseServerClient()
    const {
      data: { session },
    } = await supabase.auth.getSession()

    const email = emailFromBody || session?.user?.email || null

    if (!email) {
      return NextResponse.json(
        {
          ok: false,
          code: "missing_email",
          message: "Email is required. Sign up and provide your email.",
        },
        { status: 400 }
      )
    }

    const { error } = await supabase.auth.resend({
      type: "signup",
      email,
    })

    if (error) {
      const msg = error.message
      if (isRateLimitError(msg)) {
        return NextResponse.json(
          {
            ok: false,
            code: "rate_limited",
            message: "Please wait before requesting another email. You can request a new link once per minute.",
          },
          { status: 429 }
        )
      }
      return NextResponse.json(
        {
          ok: false,
          code: "failed",
          message: msg,
        },
        { status: 400 }
      )
    }

    return NextResponse.json({ ok: true })
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to resend email."
    return NextResponse.json({ ok: false, code: "failed", message }, { status: 500 })
  }
}
