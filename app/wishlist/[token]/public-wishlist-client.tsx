"use client"

import { useState } from "react"
import Link from "next/link"
import { Sparkle } from "lucide-react"
import { SiteLogo } from "@/components/site-logo"
import { Button } from "@/components/ui/button"
import ItemCard from "@/components/item-card"
import { EmptyState } from "@/components/empty-state"
import { PublicTheme } from "@/components/public-profile/public-theme"
import { READ_ONLY_CAPABILITIES, assertPublicCapabilities } from "@/lib/sharing/presentation/capabilities"
import { presentPublicWishlistItem } from "@/lib/sharing/presentation/adapters"
import type { CursorPage, PublicStyle, PublicWishlistItem } from "@/lib/sharing/contracts"

interface PublicWishlistClientProps {
  token: string
  ownerId: string
  nickname: string
  items: PublicWishlistItem[]
  nextCursor: string | null
  hasMore: boolean
  sharedStyle: PublicStyle | null
}

export default function PublicWishlistClient({
  token,
  ownerId,
  nickname,
  items: initialItems,
  nextCursor: initialCursor,
  hasMore: initialHasMore,
  sharedStyle,
}: PublicWishlistClientProps) {
  const capabilities = READ_ONLY_CAPABILITIES
  assertPublicCapabilities(capabilities)
  const [items, setItems] = useState(initialItems)
  const [nextCursor, setNextCursor] = useState(initialCursor)
  const [hasMore, setHasMore] = useState(initialHasMore)
  const [loadingMore, setLoadingMore] = useState(false)
  if (capabilities.canCopyToOwnDashboard) throw new Error("public token wishlist must stay read-only")

  async function loadMore() {
    if (!hasMore || !nextCursor || loadingMore) return
    setLoadingMore(true)
    try {
      const response = await fetch(
        `/api/public/wishlist/${encodeURIComponent(token)}?cursor=${encodeURIComponent(nextCursor)}`,
        {
          cache: "no-store",
        }
      )
      if (!response.ok) {
        setHasMore(false)
        setNextCursor(null)
        return
      }
      const page = (await response.json()) as CursorPage<PublicWishlistItem>
      setItems((current) => [...current, ...page.entries])
      setNextCursor(page.nextCursor)
      setHasMore(page.hasMore)
    } finally {
      setLoadingMore(false)
    }
  }

  const pageTitle = `${nickname}'s Wishlist`

  return (
    <PublicTheme style={sharedStyle}>
      <div className="min-h-screen min-w-0 overflow-hidden bg-background">
        <header className="sk-rule-b min-w-0">
          <div className="container mx-auto flex min-w-0 flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
            <div className="flex flex-row items-center gap-2">
              <SiteLogo
                href="/landing"
                className="shrink-0 hover:opacity-90"
                iconClassName="h-8 w-8"
                textClassName="text-fluid-base font-semibold"
              />
              <Link href="/landing">
                <span className="text-fluid-sm min-w-0 truncate text-muted-foreground sm:ml-auto sm:max-w-xl sm:text-left">
                  Want your own?
                </span>
              </Link>
            </div>
            <div className="min-w-0 sm:ml-auto sm:max-w-xl sm:text-right">
              <h2 className="truncate font-semibold text-foreground">{pageTitle}</h2>
              <Link
                href={`/users/${ownerId}?tab=wishlist`}
                className="text-fluid-sm text-muted-foreground hover:underline"
              >
                View profile
              </Link>
            </div>
          </div>
        </header>

        <main className="layout-shrink-visible container mx-auto min-w-0 overflow-hidden px-4 py-8">
          <h1 className="sr-only">{pageTitle}</h1>
          <div className="sk-outline rounded-md bg-light-muted p-4">
            <div className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-4">
              <h2 className="text-fluid-xl flex min-w-0 items-center truncate font-semibold">
                <Sparkle className="mr-2 h-4 w-4 shrink-0 sm:h-5 sm:w-5" />
                Wishlist
              </h2>
            </div>
            {items.length === 0 ? (
              <EmptyState className="text-fluid-sm py-8">This wishlist is empty.</EmptyState>
            ) : (
              <div className="relative grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {items.map((item) => (
                  <ItemCard
                    key={item.id}
                    item={presentPublicWishlistItem(item)}
                    variant="wishlist"
                    capabilities={capabilities}
                  />
                ))}
              </div>
            )}
            {hasMore && nextCursor ? (
              <div className="mt-4 flex justify-center">
                <Button type="button" variant="secondary" onClick={() => void loadMore()} disabled={loadingMore}>
                  {loadingMore ? "Loading…" : "Load more"}
                </Button>
              </div>
            ) : null}
          </div>
        </main>
      </div>
    </PublicTheme>
  )
}
