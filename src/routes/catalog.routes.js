// src/routes/catalog.routes.js
// Merge into your existing catalog router if you have one — these are all
// public, read-only, cacheable-at-the-edge endpoints (no requireAuth), same
// as your existing "public read categories/products/subcategories" RLS
// policies already assume.

//app.use("/api/catalog", catalogRoutes);

import { Router } from "express";
import { optionalAuth } from "../middleware/optionalAuth.middleware.js";
import { optionalSellerProfile } from "../middleware/optionalSellerProfile.middleware.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
    getCategoryGenericProducts,
    getGenericProductBrands,
    getBrandItemDetail,
    getBrandItemSellers,
    getGenericProductsFeed,
    getBrandItemsFeed,
    getBrandsPage,
    getBrandItemSellerOffer,
    getSharedProductLink,
    getLowestPriceForBrandItem,
    getFollowedIds, followBrandItem, unfollowBrandItem,
    getShopPublicInfo,
    observePriceTrends,
    getSellersPage,
    getCategoryTree,
} from "../controllers/catalog.controller.js";
import { getGroupBanners } from "../controllers/groupBanners.controller.js";
import { getHomeSections } from "../controllers/homeSections.controller.js"; // NEW (Stage 4)
import { getHomeStart } from "../controllers/homeStart.controller.js";
import { getEntityBanners } from "../controllers/entityBanners.controller.js";
import { getMarketSummary } from "../services/listPage.service.js";

const router = Router();

router.get("/categories/:categoryId/generic-products", optionalAuth, optionalSellerProfile, getCategoryGenericProducts);
router.get("/generic-products", optionalAuth, optionalSellerProfile, getGenericProductsFeed);
router.get("/generic-products/:genericProductId/brands", optionalAuth, optionalSellerProfile, getGenericProductBrands);
router.get("/followed-ids", requireAuth, getFollowedIds);
router.put("/followed/:brandItemId", requireAuth, followBrandItem);
router.delete("/followed/:brandItemId", requireAuth, unfollowBrandItem);
router.get("/shops/:shopSlug", getShopPublicInfo);
router.post("/price-trends/observe", requireAuth, observePriceTrends);
router.get("/brand-items/:brandItemId", optionalAuth, optionalSellerProfile, getBrandItemDetail);

router.get("/brands", optionalAuth, optionalSellerProfile, getBrandsPage);
router.get("/sellers", optionalAuth, optionalSellerProfile, getSellersPage);

// Categories + subcategories visible to this viewer (optionally scoped to a seller / brand).
router.get("/category-tree", optionalAuth, optionalSellerProfile, getCategoryTree);


// Admin-curated banners for product groups (public, tiny, ETag-revalidated).
router.get("/group-banners", getGroupBanners);

router.get("/entity-banners/:type", getEntityBanners);

// NEW (Stage 4) — Home shelves: Deal of the Day, Featured, Limited stock, New arrivals.
// Real brand and product counts for the marketing pages. Public and the same for everyone.
router.get("/summary", async (req, res) => {
    try {
        const summary = await getMarketSummary();
        res.set("Cache-Control", "public, max-age=300");
        res.json({ success: true, ...summary });
    } catch (e) {
        console.error("[catalog] summary failed:", e?.message);
        res.status(500).json({ success: false, message: "Couldn't load the summary." });
    }
});

// Everything Home shows a signed-out visitor, in one answer. Kept by Vercel (see the controller).
router.get("/home-start", getHomeStart);

router.get("/home-sections", optionalAuth, optionalSellerProfile, getHomeSections);

router.get("/brand-items-feed", optionalAuth, optionalSellerProfile, getBrandItemsFeed);
router.get("/brand-items/:brandItemId/sellers", optionalAuth, optionalSellerProfile, getBrandItemSellers);
router.get("/brand-items/:brandItemId/seller-offer", optionalAuth, optionalSellerProfile, getBrandItemSellerOffer);
// Shared product link: guests get a preview (public price) of PUBLIC listings; the controller decides.
router.get("/shared/:submissionId", optionalAuth, optionalSellerProfile, getSharedProductLink);
router.get("/seller-listing/lowest-price/:genericProductBrandId", optionalAuth, optionalSellerProfile, getLowestPriceForBrandItem);

export default router;

// In your main router file:
//   import catalogRoutes from "./routes/catalog.routes.js";
//   app.use("/api/catalog", catalogRoutes);