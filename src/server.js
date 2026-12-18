// src/server.js
import "dotenv/config";
import http from "http";
import { Server as SocketIOServer } from "socket.io";
import { createApp } from "./app.js";
import { verifyMailer } from "./config/mailer.js";
import { verifyAuthToken } from "./middleware/auth.middleware.js";
import { registerChatSocket } from "./socket/chatSocket.js";
import { rejectImpersonationSockets } from "./socket/rejectImpersonation.js";
import { setIO, attachRedisAdapter } from "./socket/io.js";
import { startListingExpiryScheduler } from "./services/listingExpiry.service.js";
import { startSettlementScheduler } from "./services/settlement.service.js";
import { startPaymentScheduler } from "./services/paymentScheduler.service.js";
import { startGroupBannerWatcher } from "./services/groupBanners.service.js";
import { startAiBannerWorker } from "./services/aiBanners.service.js";
import { startEmbeddingWorker } from "./services/search.service.js";
import { shutdownAnalytics } from "./services/analytics.service.js";
import { registerSalesChatSocket } from "./services/salesChat.service.js";
import { registerTaskSocket, startTaskWhatsappScheduler } from "./services/taskNotify.service.js";
import { startSalesChatReminderScheduler } from "./services/salesChatReminder.service.js";


const PORT = process.env.PORT || 4000;
const app = createApp();
const httpServer = http.createServer(app);

// Was reading CLIENT_ORIGIN (singular) while .env defines CLIENT_ORIGINS
// (plural) — the mismatch meant this was always undefined, so the
// allowed-origins list silently fell back to [], rejecting every
// handshake regardless of where it came from. Also trim each entry:
// a stray space after a comma in the .env value (e.g. "a, b") produces
// an origin string that will never match what the browser actually sends.
const allowedOrigins = (process.env.CLIENT_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const io = new SocketIOServer(httpServer, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
  },
  pingInterval: 20000,
  pingTimeout: 10000,
});

if (!allowedOrigins.length) {
  console.error("[server] CLIENT_ORIGINS is not set — all socket connections will be CORS-rejected.");
}

// Admin "act as user" sessions never get a live socket. Must stay BEFORE the auth middleware below.
rejectImpersonationSockets(io);

io.use((socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    const user = verifyAuthToken(token);
    socket.userId = user.id;
    next();
  } catch (err) {
    console.warn("[socket] handshake rejected:", err.message);
    next(new Error("Unauthorized"));
  }
});

async function start() {
  await attachRedisAdapter(io);
  setIO(io);
  registerChatSocket(io);
  registerSalesChatSocket(io);
  registerTaskSocket(io);


  httpServer.listen(PORT, () => {
    console.log(`[server] listening on http://localhost:${PORT}`);
    console.log(`[server] socket.io path: /socket.io`);
    verifyMailer();
  });
}

startListingExpiryScheduler();
// Dispute-window payout releases + "seller didn't accept in 24h" expiry sweeps (these were defined
// but never started from here). Safe if also started elsewhere: both use SKIP LOCKED in SQL.
startSettlementScheduler();
// JioPay: re-checks open payments, repairs commissions, pushes queued refunds to the gateway.
startPaymentScheduler();

startSalesChatReminderScheduler();

startTaskWhatsappScheduler();

// Home page group banners: finds new product groups every 30 min and notifies admins.
// Safe on several processes: new groups are claimed atomically before anyone is notified.
startGroupBannerWatcher();

// startEmbeddingWorker();

startAiBannerWorker();
start();

// Render sends SIGTERM on every deploy/restart: flush queued PostHog events first.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    await shutdownAnalytics();
    process.exit(0);
  });
}