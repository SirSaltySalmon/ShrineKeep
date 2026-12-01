/**
 * Forgetting the persisted dashboard cache, for sign-out, a new sandbox and the login page.
 *
 * Clearing moves an epoch. A cache writer remembers the epoch it started under and writes
 * nothing once it has moved, so a throttled write already scheduled, or one waiting for
 * the database to open, cannot put the previous account's data back after the clear. The
 * clear is announced to the browser's other tabs, which move their epoch too: a sign-out
 * in one tab must not be undone by another tab writing when it is hidden or closed.
 */

import { dashboardPersistStore } from "./idb-store"
import { settle, type DashboardPersistStore } from "./dashboard-persist"

const CHANNEL_NAME = "shrinekeep-dashboard-cache"

let epoch = 0
let channel: BroadcastChannel | null = null

function openChannel(): BroadcastChannel | null {
  if (channel) return channel
  try {
    if (typeof BroadcastChannel === "undefined") return null
    channel = new BroadcastChannel(CHANNEL_NAME)
    channel.onmessage = (event: MessageEvent) => {
      if (event.data === "clear") epoch += 1
    }
  } catch {
    channel = null
  }
  return channel
}

// Listen from the start, so a clear in another tab reaches writers in this one.
if (typeof window !== "undefined") openChannel()

/** The current clear epoch. */
export function persistEpoch(): number {
  return epoch
}

/** Deletes everything persisted and stops every writer started before, in every tab. Never rejects. */
export function clearPersistedDashboard(store: DashboardPersistStore = dashboardPersistStore): Promise<void> {
  epoch += 1
  try {
    openChannel()?.postMessage("clear")
  } catch {
    // No other tabs to tell.
  }
  return settle(() => store.clear(), undefined)
}
