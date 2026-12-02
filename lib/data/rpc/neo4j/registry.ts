import type { GraphRpcHandler } from "./shared"

/**
 * SQL function names answered from Neo4j in neo4j mode, one file per name.
 * A name that is not listed here keeps going to Postgres.
 * Loaded lazily so a route only pays for the handler it calls.
 */
type Loader = () => Promise<{ default: GraphRpcHandler }>

export const NEO4J_RPC_HANDLERS: Record<string, Loader> = {
  media_authorize_owner_reference: () => import("./media_authorize_owner_reference"),
  media_authorize_reference: () => import("./media_authorize_reference"),
  media_claim_gc: () => import("./media_claim_gc"),
  media_complete_gc: () => import("./media_complete_gc"),
  media_discard_upload: () => import("./media_discard_upload"),
  media_register_legacy_avatar: () => import("./media_register_legacy_avatar"),
  media_register_legacy_photo_for_owner: () => import("./media_register_legacy_photo_for_owner"),
  paste_box_trees_atomic: () => import("./paste_box_trees_atomic"),
  sharing_delete_boxes: () => import("./sharing_delete_boxes"),
  sharing_preview_box: () => import("./sharing_preview_box"),
  sharing_read_context: () => import("./sharing_read_context"),
  sharing_read_item_detail: () => import("./sharing_read_item_detail"),
  sharing_read_owner_settings: () => import("./sharing_read_owner_settings"),
  sharing_read_page: () => import("./sharing_read_page"),
  sharing_read_stats: () => import("./sharing_read_stats"),
  sharing_resolve_wishlist_token: () => import("./sharing_resolve_wishlist_token"),
  sharing_update_box: () => import("./sharing_update_box"),
  sharing_update_owner_settings: () => import("./sharing_update_owner_settings"),
  social_mark_read: () => import("./social_mark_read"),
  social_mutate: () => import("./social_mutate"),
  social_read_page: () => import("./social_read_page"),
  social_retain_history: () => import("./social_retain_history"),
  social_send_request: () => import("./social_send_request"),
}
