// The product page address is https://www.bbm.business/<product-slug>.
// Keep this file in step with frontend/src/utils/productPath.js.

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// First words of the site's own addresses. A product may never take one of these over: such a
// product uses its id as its address instead. Add a word here when you add a page at the site root.
export const RESERVED = new Set([
    "home", "brands", "brand", "sellers", "seller", "shop", "product", "products", "p", "brand-item",
    "buy", "sell", "sales", "save", "grow", "cart", "orders", "chat", "payment", "account", "admin",
    "login", "join-team", "impersonate",
    "services", "pricing", "fees", "contact", "contact-us", "terms", "terms-and-conditions",
    "privacy", "privacy-policy", "refund", "refund-policy", "refund-and-cancellation",
    "cancellation-policy", "return-policy", "return-and-refund",
    "categories", "category", "subcategory", "transport-library", "wallet", "credit", "search",
    "help", "support", "about", "about-us", "faq", "blog",
    "api", "assets", "ingest", "icons", "fonts", "index",
]);

export const isUuid = (s) => UUID_RE.test(String(s || ""));

export function productPath(product) {
    const slug = product?.slug;
    return `/${encodeURIComponent(slug && !RESERVED.has(slug) ? slug : product?.id)}`;
}

// "/cfl-ball-bearing-6310-cfl" -> "cfl-ball-bearing-6310-cfl"; null for every other kind of address.
export function productKeyFromPath(path) {
    const key = /^\/([^/]+)$/.exec(path)?.[1];
    return key && !RESERVED.has(key.toLowerCase()) ? key : null;
}
