import type { Driver } from "neo4j-driver"

/**
 * Constraints and indexes for the graph model in docs/neo4j-graph-model.md.
 *
 * Property uniqueness only: existence, type and key constraints are Enterprise
 * features, and the same schema has to run on the local Community image and on
 * Aura. Every statement is idempotent.
 */
export const GRAPH_SCHEMA_STATEMENTS: readonly string[] = [
  "CREATE CONSTRAINT user_id IF NOT EXISTS FOR (n:User) REQUIRE n.id IS UNIQUE",
  "CREATE CONSTRAINT box_id IF NOT EXISTS FOR (n:Box) REQUIRE n.id IS UNIQUE",
  "CREATE CONSTRAINT item_id IF NOT EXISTS FOR (n:Item) REQUIRE n.id IS UNIQUE",
  "CREATE CONSTRAINT tag_id IF NOT EXISTS FOR (n:Tag) REQUIRE n.id IS UNIQUE",
  "CREATE CONSTRAINT photo_id IF NOT EXISTS FOR (n:Photo) REQUIRE n.id IS UNIQUE",
  "CREATE CONSTRAINT value_point_id IF NOT EXISTS FOR (n:ValuePoint) REQUIRE n.id IS UNIQUE",
  "CREATE CONSTRAINT notification_id IF NOT EXISTS FOR (n:Notification) REQUIRE n.id IS UNIQUE",
  // tags UNIQUE(user_id, name)
  "CREATE CONSTRAINT tag_owner_name IF NOT EXISTS FOR (n:Tag) REQUIRE (n.user_id, n.name) IS UNIQUE",
  // user_settings.wishlist_share_token UNIQUE (applies only where the property is set)
  "CREATE CONSTRAINT user_wishlist_share_token IF NOT EXISTS FOR (n:User) REQUIRE n.wishlist_share_token IS UNIQUE",
  // social_notifications UNIQUE(recipient_id, event_id, kind)
  "CREATE CONSTRAINT notification_event IF NOT EXISTS FOR (n:Notification) REQUIRE (n.recipient_id, n.event_id, n.kind) IS UNIQUE",
  // Owner-anchored lookups: every query filters by the acting user.
  "CREATE INDEX box_owner IF NOT EXISTS FOR (n:Box) ON (n.user_id)",
  "CREATE INDEX item_owner_kind IF NOT EXISTS FOR (n:Item) ON (n.user_id, n.is_wishlist)",
  "CREATE INDEX tag_owner IF NOT EXISTS FOR (n:Tag) ON (n.user_id)",
  "CREATE INDEX value_point_recorded IF NOT EXISTS FOR (n:ValuePoint) ON (n.recorded_at)",
  "CREATE INDEX notification_recipient IF NOT EXISTS FOR (n:Notification) ON (n.recipient_id, n.created_at)",
  "CREATE FULLTEXT INDEX item_text IF NOT EXISTS FOR (n:Item) ON EACH [n.name, n.description]",
  // "Is this stored file still referenced?" checks before any file is collected.
  "CREATE INDEX photo_asset IF NOT EXISTS FOR (n:Photo) ON (n.asset_id)",
  // Photos that name a stored file by path only (legacy rows without an asset id).
  "CREATE INDEX photo_storage_path IF NOT EXISTS FOR (n:Photo) ON (n.storage_path)",
  "CREATE INDEX user_avatar_asset IF NOT EXISTS FOR (n:User) ON (n.avatar_asset_id)",
  // The social retention job prunes by age.
  "CREATE INDEX social_rate_limit_expiry IF NOT EXISTS FOR (n:SocialRateLimit) ON (n.expires_at)",
]

/** Apply the schema and wait until every index is usable. */
export async function applyGraphSchema(driver: Driver, database: string): Promise<void> {
  for (const statement of GRAPH_SCHEMA_STATEMENTS) {
    await driver.executeQuery(statement, {}, { database })
  }
  await driver.executeQuery("CALL db.awaitIndexes(120)", {}, { database })
}
