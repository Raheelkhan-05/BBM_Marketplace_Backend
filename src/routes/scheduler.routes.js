// routes/scheduler.routes.js   (mount: app.use("/api/scheduler", schedulerRoutes))
import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { taskContext } from "../controllers/tasks.controller.js";
import { listSchedule } from "../controllers/scheduler.controller.js";

const router = Router();
router.get("/", requireAuth, taskContext, listSchedule);

export default router;
