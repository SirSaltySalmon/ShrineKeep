import { redirect } from "next/navigation"
import { getRequestSession } from "@/lib/supabase/session"

export default async function Home() {
  const { user } = await getRequestSession()

  if (user) {
    redirect("/dashboard")
  }

  redirect("/landing")
}
