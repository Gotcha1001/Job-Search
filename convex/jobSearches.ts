import { v } from "convex/values";
import { internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import {
  getCurrentUser,
  normalizeQuery,
  SEARCH_CACHE_TTL_MS,
  DEFAULT_LOCATION,
} from "./lib";

export const start = mutation({
  args: { query: v.string(), location: v.optional(v.string()) },
  returns: v.id("jobSearches"),
  handler: async (ctx, { query: rawQuery, location: rawLocation }) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new Error("Unauthorized");

    const trimmedQuery = rawQuery.trim();
    // Explicit arg wins, then the user's saved preference, then the
    // hardcoded default -- so a one-off search can override without
    // changing the user's stored location.
    const trimmedLocation = rawLocation?.trim();
    const location =
      trimmedLocation && trimmedLocation.length > 0
        ? trimmedLocation
        : (user.location ?? DEFAULT_LOCATION);
    const normalizedQuery = normalizeQuery(trimmedQuery, location);

    // --- Cache check --------------------------------------------------
    // Reuse the most recent completed report for this job query (in this
    // location) instead of paying for a fresh jobs-API call. Note the TTL
    // is much shorter than the old price cache (see lib.ts) since job
    // postings churn.
    const cachedSearch = await ctx.db
      .query("jobSearches")
      .withIndex("by_normalized_query", (q) =>
        q.eq("normalizedQuery", normalizedQuery),
      )
      .filter((q) => q.eq(q.field("status"), "complete"))
      .order("desc")
      .first();

    if (
      cachedSearch &&
      Date.now() - cachedSearch.createdAt < SEARCH_CACHE_TTL_MS
    ) {
      const cachedReport = await ctx.db
        .query("jobReports")
        .withIndex("by_search", (q) => q.eq("searchId", cachedSearch._id))
        .first();

      if (cachedReport) {
        // New history row for *this* user/search, but no external calls --
        // just a copy of the cached report attached to the new searchId.
        const searchId = await ctx.db.insert("jobSearches", {
          userId: user._id,
          query: trimmedQuery,
          normalizedQuery,
          location,
          status: "complete",
          createdAt: Date.now(),
        });
        await ctx.db.insert("jobReports", {
          searchId,
          query: trimmedQuery,
          jobs: cachedReport.jobs,
          summary: cachedReport.summary,
          sources: cachedReport.sources,
          createdAt: Date.now(),
        });
        return searchId;
      }
    }

    // --- No usable cache entry: run the real pipeline ------------------
    const searchId = await ctx.db.insert("jobSearches", {
      userId: user._id,
      query: trimmedQuery,
      normalizedQuery,
      location,
      status: "pending",
      createdAt: Date.now(),
    });

    await ctx.scheduler.runAfter(0, internal.jobActions.research, {
      searchId,
      query: trimmedQuery,
      location,
    });

    return searchId;
  },
});

export const getMine = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id("jobSearches"),
      _creationTime: v.float64(),
      query: v.string(),
      normalizedQuery: v.string(),
      location: v.string(),
      status: v.union(
        v.literal("pending"),
        v.literal("complete"),
        v.literal("failed"),
      ),
      createdAt: v.float64(),
    }),
  ),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const searches = await ctx.db
      .query("jobSearches")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .order("desc")
      .take(20);
    return searches.map((search) => ({
      _id: search._id,
      _creationTime: search._creationTime,
      query: search.query,
      normalizedQuery: search.normalizedQuery,
      location: search.location,
      status: search.status,
      createdAt: search.createdAt,
    }));
  },
});

export const getReport = query({
  args: { searchId: v.id("jobSearches") },
  handler: async (ctx, { searchId }) => {
    return await ctx.db
      .query("jobReports")
      .withIndex("by_search", (q) => q.eq("searchId", searchId))
      .first();
  },
});

export const getAll = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id("jobSearches"),
      _creationTime: v.float64(),
      query: v.string(),
      normalizedQuery: v.string(),
      location: v.string(),
      status: v.union(
        v.literal("pending"),
        v.literal("complete"),
        v.literal("failed"),
      ),
      createdAt: v.float64(),
    }),
  ),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];
    const searches = await ctx.db
      .query("jobSearches")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .order("desc")
      .take(200);
    return searches.map((search) => ({
      _id: search._id,
      _creationTime: search._creationTime,
      query: search.query,
      normalizedQuery: search.normalizedQuery,
      location: search.location,
      status: search.status,
      createdAt: search.createdAt,
    }));
  },
});

// Internal-only helper used by jobActions.research as a race guard: if
// another request for the same normalized query (query + location)
// completed while this one was queued, reuse it instead of hitting the
// jobs API again.
export const findCompletedForNormalizedQuery = internalQuery({
  args: {
    normalizedQuery: v.string(),
    excludeSearchId: v.id("jobSearches"),
  },
  handler: async (ctx, { normalizedQuery, excludeSearchId }) => {
    const candidate = await ctx.db
      .query("jobSearches")
      .withIndex("by_normalized_query", (q) =>
        q.eq("normalizedQuery", normalizedQuery),
      )
      .filter((q) => q.eq(q.field("status"), "complete"))
      .order("desc")
      .first();
    if (!candidate || candidate._id === excludeSearchId) return null;
    return candidate;
  },
});

// Deletes a search and its associated report. Scoped to the current user --
// throws rather than silently no-op-ing if the search doesn't belong to
// them, so a stale/tampered id in the UI surfaces as an error instead of
// looking like it succeeded.
export const remove = mutation({
  args: { searchId: v.id("jobSearches") },
  returns: v.null(),
  handler: async (ctx, { searchId }) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new Error("Unauthorized");

    const search = await ctx.db.get(searchId);
    if (!search) throw new Error("Search not found");
    if (search.userId !== user._id) {
      throw new Error("Not authorized to delete this search");
    }

    const reports = await ctx.db
      .query("jobReports")
      .withIndex("by_search", (q) => q.eq("searchId", searchId))
      .collect();
    for (const report of reports) {
      await ctx.db.delete(report._id);
    }

    await ctx.db.delete(searchId);
    return null;
  },
});

export const getPublicReport = query({
  args: { searchId: v.id("jobSearches") },
  handler: async (ctx, { searchId }) => {
    const search = await ctx.db.get(searchId);
    if (!search || search.status !== "complete") return null;
    const report = await ctx.db
      .query("jobReports")
      .withIndex("by_search", (q) => q.eq("searchId", searchId))
      .first();
    if (!report) return null;
    return {
      query: report.query,
      jobs: report.jobs ?? [],
      summary: report.summary,
      sources: report.sources,
      createdAt: report.createdAt,
    };
  },
});
