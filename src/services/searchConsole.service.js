// src/services/searchConsole.service.js
// Reads from (and submits the sitemap to) Google Search Console with a Google service account.
//
// Env: GOOGLE_SEARCH_CONSOLE_KEY = the service account's JSON key, on one line.
// Add the account's email address in Search Console: Settings > Users and permissions > Full.
// Optional: GOOGLE_SEARCH_CONSOLE_SITE, if the property is not found by itself
// ("sc-domain:bbm.business" or "https://www.bbm.business/").
import { SITE } from "./seo.service.js";

const SCOPE = "https://www.googleapis.com/auth/webmasters";
const TIMEOUT_MS = 20_000;

export const isConnected = () => Boolean(process.env.GOOGLE_SEARCH_CONSOLE_KEY);

let session = null; // Promise<{ client, site }>, shared by all calls

async function connect() {
    let key;
    try {
        key = JSON.parse(process.env.GOOGLE_SEARCH_CONSOLE_KEY);
    } catch {
        throw new Error("GOOGLE_SEARCH_CONSOLE_KEY is not valid JSON.");
    }
    const { JWT } = await import("google-auth-library");
    const client = new JWT({ email: key.client_email, key: key.private_key, scopes: [SCOPE] });

    let site = process.env.GOOGLE_SEARCH_CONSOLE_SITE;
    if (!site) {
        const { data } = await client.request({ url: "https://www.googleapis.com/webmasters/v3/sites", timeout: TIMEOUT_MS });
        const mine = (data.siteEntry || []).map((s) => s.siteUrl);
        const domain = new URL(SITE).hostname.replace(/^www\./, "");
        site = [`sc-domain:${domain}`, `${SITE}/`].find((s) => mine.includes(s));
    }
    if (!site) throw new Error("The service account has no access to this website in Search Console yet.");
    return { client, site };
}

function getSession() {
    session ??= connect().catch((e) => { session = null; throw e; });
    return session;
}

export async function inspectUrl(url) {
    const { client, site } = await getSession();
    const { data } = await client.request({
        url: "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect",
        method: "POST",
        data: { inspectionUrl: url, siteUrl: site },
        timeout: TIMEOUT_MS,
    });
    const r = data?.inspectionResult?.indexStatusResult || {};
    return {
        verdict: r.verdict || null,
        coverage: r.coverageState || null,
        canonical: r.googleCanonical || null,
        lastCrawl: r.lastCrawlTime || null,
    };
}

// Clicks, impressions, click rate and average position. dimensions: "date", "query", "page".
export async function searchNumbers({ start, end, dimensions = [], rowLimit = 250 }) {
    const { client, site } = await getSession();
    const { data } = await client.request({
        url: `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(site)}/searchAnalytics/query`,
        method: "POST",
        data: { startDate: start, endDate: end, dimensions, rowLimit, type: "web" },
        timeout: TIMEOUT_MS,
    });
    return (data.rows || []).map((r) => ({ keys: r.keys || [], clicks: r.clicks || 0, impressions: r.impressions || 0, ctr: r.ctr || 0, position: r.position || 0 }));
}

export async function listSitemaps() {
    const { client, site } = await getSession();
    const { data } = await client.request({
        url: `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(site)}/sitemaps`, timeout: TIMEOUT_MS,
    });
    return (data.sitemap || []).map((s) => ({
        path: s.path, lastRead: s.lastDownloaded || null, pending: Boolean(s.isPending),
        errors: Number(s.errors) || 0, warnings: Number(s.warnings) || 0,
        submitted: (s.contents || []).reduce((n, c) => n + (Number(c.submitted) || 0), 0),
    }));
}

export const siteName = async () => (await getSession()).site;

export async function submitSitemap() {
    const { client, site } = await getSession();
    await client.request({
        url: `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(site)}/sitemaps/${encodeURIComponent(`${SITE}/sitemap.xml`)}`,
        method: "PUT",
        timeout: TIMEOUT_MS,
    });
}
