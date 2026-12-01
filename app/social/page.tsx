import { redirect } from "next/navigation"
import { getRequestSession } from "@/lib/supabase/session"
import SocialClient from "./social-client"

export default async function SocialPage() {
  const { supabase, user: authUser } = await getRequestSession()

  if (!authUser) {
    redirect("/auth/login")
  }

  const { data: user } = await supabase
    .from("users")
    .select("is_sandbox")
    .eq("id", authUser.id)
    .single()

  return <SocialClient actorId={authUser.id} sandbox={user?.is_sandbox === true} />
}
