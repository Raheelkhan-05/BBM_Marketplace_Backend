import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import authRoutes from "./routes/auth.routes.js";
import seoRoutes from "./routes/seo.routes.js";
import sellerRoutes from "./routes/seller.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import notificationRoutes from "./routes/notifications.routes.js";
import shopRoutes from "./routes/shop.routes.js";
import hierarchySearchRoutes from "./routes/hierarchysearch.routes.js";
import catalogLandingRoutes from "./routes/catalogLanding.routes.js";
import catalogImportRoutes from "./routes/catalogImport.routes.js";
import whatsappRoutes from "./routes/whatsapp.routes.js";
import sellerCatalogListingsRouter from "./routes/sellerCatalogListings.routes.js";
import bulkListingsRoutes from "./routes/bulkListings.routes.js";
import adminSellerSubmissionsRouter from "./routes/adminSellerSubmissions.routes.js";
import catalogSearchRoutes from "./routes/catalogSearch.routes.js";
import ordersRoutes from "./routes/orders.routes.js";
import sellerOrdersRoutes from "./routes/sellerOrders.routes.js";
import buyerAddressRoutes from "./routes/buyerAddresses.routes.js";
import catalogRoutes from "./routes/catalog.routes.js";
import geoRoutes from "./routes/geo.routes.js";
import listingPolicyOptionsRoutes from "./routes/listingPolicyOptions.routes.js";
import chatRoutes from "./routes/chat.routes.js";
import creditRoutes from "./routes/credit.routes.js";
import cartRoutes from "./routes/cart.routes.js";
import sellerWalletRoutes from "./routes/wallet.routes.js";
import contactsRoutes from "./routes/contacts.routes.js";
import buyerBusinessProfileRoutes from "./routes/buyerBusinessProfile.routes.js";
import helpRoutes from "./routes/help.routes.js";
import transportLibraryRoutes from "./routes/transportLibrary.routes.js";
import adminAuthRoutes from "./routes/adminAuth.routes.js";
import customPricingRoutes from "./routes/customPricing.routes.js";
import rfqRoutes from "./routes/rfq.routes.js";
import paymentsPublicRoutes from "./routes/paymentsPublic.routes.js";
import paymentsRoutes from "./routes/payments.routes.js";
import adminPaymentsRoutes from "./routes/adminPayments.routes.js";
import sellerCustomersRoutes from "./routes/sellerCustomers.routes.js";
import adminFinanceRoutes from "./routes/adminFinance.routes.js";
import teamRoutes from "./routes/team.routes.js";
import rolesRoutes from "./routes/roles.routes.js";
import adminSellerListingsRoutes from "./routes/adminSellerListings.routes.js";
import salesRoutes from "./routes/sales.routes.js";
import { impersonationGuard } from "./middleware/impersonationGuard.middleware.js";
import { impersonationEnforcer } from "./middleware/impersonationEnforcer.middleware.js";
import orderBookTeamRoutes from "./routes/orderBookTeam.routes.js";
import salesMonitorRoutes from "./routes/salesMonitor.routes.js";
import { apiAnalytics } from "./middleware/apiAnalytics.middleware.js";
import { captureServerException } from "./services/analytics.service.js";
import salesChatRoutes from "./routes/salesChat.routes.js";
import partnerRoutes from "./routes/partner.routes.js";
import gstAccessRoutes from "./routes/gstAccess.routes.js";
import adminProductImageRequestsRouter from "./routes/adminProductImageRequests.routes.js";
import impersonationRoutes from "./routes/impersonation.routes.js";
import adminImpersonationRoutes from "./routes/adminImpersonation.routes.js";
import orderTransportRoutes from "./routes/orderTransport.routes.js";
import adsRoutes from "./routes/ads.routes.js";
import tasksRoutes from "./routes/tasks.routes.js";
import productQaRoutes from "./routes/productQa.routes.js";
import adminWhatsappRoutes from "./routes/adminWhatsapp.routes.js";
import adminSeoIndexRoutes from "./routes/adminSeoIndex.routes.js";
import adminBrandContentRoutes from "./routes/adminBrandContent.routes.js";
import adminProductSeoRoutes from "./routes/adminProductSeo.routes.js";
import schedulerRoutes from "./routes/scheduler.routes.js";

export function createApp() {
  const app = express();

  // Render (and most PaaS) sit behind a reverse proxy. Trusting exactly
  // one hop means we use the proxy's X-Forwarded-For value for req.ip,
  // which express-rate-limit needs to key limits per real client IP.
  app.set("trust proxy", 1);

  app.use(helmet());

  // Gzip/brotli-compresses every response body (JSON, HTML, etc) before it
  // goes over the wire. Your catalog/feed responses are JSON — plain text —
  // which typically compresses 70-80%, so a 200KB response becomes roughly
  // 40-50KB actually transferred. Every modern browser sends
  // "Accept-Encoding: gzip, br" automatically and decompresses on arrival
  // for free, so this is pure savings with no client-side change needed.
  // Placed early, before routes, so it wraps every response this app sends.
  app.use(compression());

  // PostHog API analytics: records status codes, durations and errors (never bodies,
  // headers other than the opt-in distinct id, or query strings). Sampled to protect the
  // free tier. Placed before the payments webhook so those requests are measured too.
  app.use(apiAnalytics);

  // JioPay's webhook (server-to-server) and the buyer's browser return (a cross-site form POST that
  // carries an Origin header) must be reachable WITHOUT the browser CORS allow-list below, so they
  // are mounted here, before cors(). They parse their own bodies and authenticate by secureHash.
  app.use(paymentsPublicRoutes);

  const allowedOrigins = (
    process.env.CLIENT_ORIGINS ||
    "http://localhost:5173"
  )
    .split(",")
    .map(origin => origin.trim());

  app.use(
    cors({
      origin(origin, callback) {
        // Allow non-browser requests (Postman, curl, server-to-server)
        if (!origin) {
          return callback(null, true);
        }

        if (allowedOrigins.includes(origin)) {
          return callback(null, true);
        }

        return callback(new Error(`CORS blocked for origin: ${origin}`));
      },
      credentials: true,
    })
  );

  app.use(express.json({ limit: "6mb" }));
  app.use("/api/partner", partnerRoutes);
  // Admin "act as seller" sessions only. Normal tokens pass straight through (no signature check, no cost).
  // Must stay BEFORE every /api router below, so a restricted session can never reach an unlisted route.
  app.use("/api", impersonationGuard);
  // Full admin "act as user" sessions (tokens carrying an `ims` claim). Validates the session on every request,
  // blocks identity/money actions, skips read receipts and logs every write. Normal tokens pass straight through.
  app.use("/api", impersonationEnforcer);

  app.get("/health", (req, res) => res.json({ ok: true }));
  app.get("/api/my-ip", async (req, res) => {
    const response = await fetch("https://api.ipify.org?format=json");
    const data = await response.json();
    res.json({
      ip: data.ip
    });
  });

  app.use("/api/auth", authRoutes);
  app.use("/api/impersonation", impersonationRoutes);
  app.use("/api/tasks", tasksRoutes);
  app.use("/api/scheduler", schedulerRoutes);
  app.use("/api/seo", seoRoutes);
  app.use("/api/sales", salesRoutes);
  app.use("/api/seller/gst-access", gstAccessRoutes);
  app.use("/api/seller/customers", sellerCustomersRoutes);
  app.use("/api/seller/catalog", sellerCatalogListingsRouter);
  app.use("/api/seller/bulk", bulkListingsRoutes);
  app.use("/api/seller/orders", sellerOrdersRoutes);
  app.use("/api/seller/order-book", orderBookTeamRoutes);
  app.use("/api/seller/wallet", sellerWalletRoutes);
  app.use("/api/seller/custom-pricing", customPricingRoutes);
  app.use("/api/admin/seller-listings", adminSellerListingsRoutes);
  app.use("/api/admin/product-image-requests", adminProductImageRequestsRouter);
  app.use("/api/admin/seller-submissions", adminSellerSubmissionsRouter);
  app.use("/api/seller", sellerRoutes);
  app.use("/api/admin/auth", adminAuthRoutes);
  // Must stay BEFORE "/api/admin" so it is matched first.
  app.use("/api/admin/impersonation", adminImpersonationRoutes);
  app.use("/api/admin/finance", adminFinanceRoutes);
  app.use("/api/admin/payments", adminPaymentsRoutes);
  app.use("/api/admin/whatsapp", adminWhatsappRoutes)
  app.use("/api/admin/seo-index", adminSeoIndexRoutes);
  app.use("/api/admin/brand-content", adminBrandContentRoutes);
  app.use("/api/admin/product-seo", adminProductSeoRoutes);
  app.use("/api/admin", adminRoutes);
  app.use("/api/notifications", notificationRoutes);
  app.use("/api/shop", shopRoutes);
  app.use("/api/search", hierarchySearchRoutes);
  app.use("/api/catalog-search", catalogSearchRoutes);
  // app.use("/api/catalog", catalogLandingRoutes);
  app.use("/api/catalogs", catalogImportRoutes);
  app.use("/api/chat", chatRoutes);
  app.use("/api/whatsapp", whatsappRoutes);
  app.use("/api/orders", ordersRoutes);
  app.use("/api/payments", paymentsRoutes);
  app.use("/api/rfq", rfqRoutes);
  app.use("/api/buyer/addresses", buyerAddressRoutes);
  app.use("/api/buyer/business-profile", buyerBusinessProfileRoutes);
  app.use("/api/catalog", catalogRoutes);
  app.use("/api/geo", geoRoutes);
  app.use("/api/contacts", contactsRoutes);
  app.use("/api/listing-policy-options", listingPolicyOptionsRoutes);
  app.use("/api/credit", creditRoutes);
  app.use("/api/cart", cartRoutes);
  app.use("/api/help", helpRoutes);
  app.use("/api/transport-library", transportLibraryRoutes);
  app.use("/api/order-transport", orderTransportRoutes);
  app.use("/api/team/roles", rolesRoutes);
  app.use("/api/team", teamRoutes);
  app.use("/api/sales-monitor", salesMonitorRoutes);
  app.use("/api/sales-chat", salesChatRoutes);
  app.use("/api/ads", adsRoutes);
  app.use("/api/product-qa", productQaRoutes);

  app.use((err, req, res, next) => {
    console.error(err);
    // Only the error message + route is sent to PostHog; no request body or headers.
    captureServerException(err, req, { route: req.originalUrl.split("?")[0], method: req.method });
    res.status(500).json({
      success: false,
      message: "Something went wrong.",
    });
  });

  return app;
}