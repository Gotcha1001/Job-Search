import type { QueryCtx, MutationCtx } from "./_generated/server";

// How long a completed report stays eligible for cache reuse before we
// consider it stale and re-scrape. Job postings churn faster than product
// prices did, so this is deliberately much shorter than the old 6h TTL.
export const SEARCH_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

// Fallback location used when a search doesn't specify one and the user
// has no saved preference. SerpApi's google_jobs engine takes a free-text
// `location` param (city, region, country, or "Remote"), so there's no
// fixed code list to validate against -- just a sensible default.
export const DEFAULT_LOCATION = "United States";

// Cache key now includes the location -- the same job query needs a
// separate cached report per region, since postings differ (e.g.
// "software engineer" in "Durban" surfaces different listings than
// "software engineer" in "Remote").
export function normalizeQuery(query: string, location: string): string {
  return `${location.trim().toLowerCase()}:${query.trim().toLowerCase()}`;
}

// Shared identity -> users-table lookup. Returns null if signed out or if
// the Clerk identity has no matching row yet (rather than throwing), so
// queries can early-return [] and mutations can decide how strict to be.
export async function getCurrentUser(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return null;
  return await ctx.db
    .query("users")
    .withIndex("by_clerk_id", (q) => q.eq("clerkId", identity.subject))
    .first();
}
