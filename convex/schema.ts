import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  users: defineTable({
    clerkId: v.string(),
    email: v.string(),
    name: v.string(),
    imageUrl: v.optional(v.string()),
    role: v.union(v.literal("admin"), v.literal("user")),
    // Free-text city/region (e.g. "Durban, South Africa", "Remote") used as
    // the default location for this user's job searches -- passed straight
    // through to SerpApi's google_jobs `location` param. Optional so
    // existing users without a preference fall back to DEFAULT_LOCATION.
    location: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_clerk_id", ["clerkId"]),

  jobSearches: defineTable({
    userId: v.id("users"),
    query: v.string(),
    // Lowercased/trimmed copy of `query` prefixed with the location string,
    // used purely for cache lookups so "software engineer" searched in
    // "Durban" and "Remote" are cached separately -- see normalizeQuery in
    // lib.ts.
    normalizedQuery: v.string(),
    // Free-text location this search ran against (drives SerpApi's
    // `location` param and therefore which postings show up).
    location: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("complete"),
      v.literal("failed"),
    ),
    // Short machine-readable code set when status is "failed", e.g.
    // "missing_api_key" | "http_429" | "serpapi_error: ..." | "no_results" |
    // "no_valid_jobs_after_filter" | "exception". Lets the dashboard/logs
    // distinguish failure causes without re-running the search. Optional
    // since older rows predate this field.
    failureReason: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_query", ["query"])
    // Powers the caching lookup in jobSearches.start and the race-guard
    // re-check in jobActions.research.
    .index("by_normalized_query", ["normalizedQuery"]),

  // The generated report + raw job listings for a search
  jobReports: defineTable({
    searchId: v.id("jobSearches"),
    query: v.string(),
    jobs: v.array(
      v.object({
        company: v.string(),
        title: v.string(),
        location: v.string(),
        via: v.optional(v.string()), // source site, e.g. "via LinkedIn"
        salary: v.optional(v.string()),
        postedAt: v.optional(v.string()),
        scheduleType: v.optional(v.string()), // e.g. "Full-time"
        applyUrl: v.string(),
      }),
    ),
    summary: v.string(),
    sources: v.array(
      v.object({
        title: v.string(),
        url: v.string(),
      }),
    ),
    createdAt: v.number(),
  }).index("by_search", ["searchId"]),
});
