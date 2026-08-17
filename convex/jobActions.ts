"use node";

import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { normalizeQuery } from "./lib";

interface SerpApiJobResult {
  title: string;
  company_name?: string;
  location?: string;
  via?: string; // e.g. "via LinkedIn"
  description?: string;
  detected_extensions?: {
    posted_at?: string;
    schedule_type?: string;
    salary?: string;
  };
  apply_options?: { title?: string; link?: string }[];
}

interface SerpApiJobsResponse {
  jobs_results?: SerpApiJobResult[];
  search_metadata?: { status?: string };
  error?: string;
}

interface JobListing {
  company: string;
  title: string;
  location: string;
  via?: string;
  salary?: string;
  postedAt?: string;
  scheduleType?: string;
  applyUrl: string;
}

export const research = internalAction({
  args: {
    searchId: v.id("jobSearches"),
    query: v.string(),
    location: v.string(),
  },
  handler: async (ctx, { searchId, query: jobQuery, location }) => {
    try {
      // --- Race guard ----------------------------------------------------
      // The cache check in jobSearches.start happens at insert time. If two
      // requests for the same query+location land close enough together,
      // both can miss the cache and both schedule this action. Re-check
      // right before spending money: if another in-flight/just-finished
      // search for the same normalized query already completed, copy its
      // report instead of hitting SerpApi again.
      const normalizedQuery = normalizeQuery(jobQuery, location);
      const existingCompleted = await ctx.runQuery(
        internal.jobSearches.findCompletedForNormalizedQuery,
        { normalizedQuery, excludeSearchId: searchId },
      );

      if (existingCompleted) {
        console.log("[jobActions] race guard hit -- copying existing report", {
          normalizedQuery,
          fromSearchId: existingCompleted._id,
        });
        await ctx.runMutation(internal.jobMutations.copyReport, {
          fromSearchId: existingCompleted._id,
          toSearchId: searchId,
          query: jobQuery,
        });
        return;
      }

      const serpApiKey = process.env.SERPAPI_API_KEY;
      if (!serpApiKey) {
        console.error("[jobActions] SERPAPI_API_KEY missing");
        await ctx.runMutation(internal.jobMutations.markFailed, {
          searchId,
          reason: "missing_api_key",
        });
        return;
      }

      // SerpApi/Google Jobs' `location` param must resolve to a real
      // geographic place (city, region, or country) from Google's own
      // location database -- "Remote" is NOT a valid value for it and
      // returns a 400. Google Jobs instead treats "remote" as a query
      // keyword, the same way a real user would search. So: if the saved/
      // typed location is literally "Remote", we drop the location param
      // and fold "remote" into `q` instead; otherwise we pass location
      // through as normal.
      const isRemote = location.trim().toLowerCase() === "remote";

      const params = new URLSearchParams({
        engine: "google_jobs",
        api_key: serpApiKey,
        hl: "en",
      });

      if (isRemote) {
        params.set("q", `${jobQuery} remote`);
      } else {
        params.set("q", jobQuery);
        params.set("location", location);
      }

      console.log("[jobActions] requesting SerpApi", {
        jobQuery,
        location,
        isRemote,
      });

      const serpRes = await fetch(`https://serpapi.com/search.json?${params}`);
      if (!serpRes.ok) {
        const body = await serpRes.text();
        console.error("[jobActions] SerpApi HTTP error", serpRes.status, body);
        await ctx.runMutation(internal.jobMutations.markFailed, {
          searchId,
          reason: `http_${serpRes.status}`,
        });
        return;
      }

      const data = (await serpRes.json()) as SerpApiJobsResponse;
      console.log("[jobActions] SerpApi response", {
        status: data.search_metadata?.status,
        rawResultCount: data.jobs_results?.length ?? 0,
      });

      if (data.error) {
        console.error("[jobActions] SerpApi error", data.error);
        await ctx.runMutation(internal.jobMutations.markFailed, {
          searchId,
          reason: `serpapi_error: ${data.error}`,
        });
        return;
      }

      const rawResults = data.jobs_results ?? [];
      if (rawResults.length === 0) {
        console.warn("[jobActions] zero jobs_results", { jobQuery, location });
        await ctx.runMutation(internal.jobMutations.markFailed, {
          searchId,
          reason: "no_results",
        });
        return;
      }

      const jobs: JobListing[] = [];

      for (const r of rawResults) {
        const applyUrl = r.apply_options?.find((o) => o.link)?.link;
        if (!r.company_name || !applyUrl) continue;
        jobs.push({
          company: r.company_name,
          title: r.title,
          location: r.location ?? location,
          via: r.via,
          salary: r.detected_extensions?.salary,
          postedAt: r.detected_extensions?.posted_at,
          scheduleType: r.detected_extensions?.schedule_type,
          applyUrl,
        });
      }

      if (jobs.length === 0) {
        console.warn(
          "[jobActions] all raw results dropped (missing company_name or applyUrl)",
          rawResults.map((r) => ({
            title: r.title,
            hasCompany: !!r.company_name,
            hasApplyUrl: !!r.apply_options?.some((o) => o.link),
          })),
        );
        await ctx.runMutation(internal.jobMutations.markFailed, {
          searchId,
          reason: "no_valid_jobs_after_filter",
        });
        return;
      }

      const companyCount = new Set(jobs.map((j) => j.company)).size;
      const locationLabel = isRemote ? "remote roles" : location;
      const summary =
        jobs.length === 1
          ? `Found one listing for "${jobQuery}" at ${jobs[0].company}.`
          : `Found ${jobs.length} listings for "${jobQuery}" across ${companyCount} ${
              companyCount === 1 ? "company" : "companies"
            } for ${locationLabel}. Most recent: ${jobs[0].title} at ${jobs[0].company}.`;

      console.log("[jobActions] success", {
        jobCount: jobs.length,
        companyCount,
      });

      await ctx.runMutation(internal.jobMutations.saveReport, {
        searchId,
        query: jobQuery,
        jobs,
        summary,
        sources: [], // SerpApi returns structured data directly, no page citations needed
      });
    } catch (e) {
      console.error("[jobActions] Unhandled error", e);
      await ctx.runMutation(internal.jobMutations.markFailed, {
        searchId,
        reason: "exception",
      });
    }
  },
});
