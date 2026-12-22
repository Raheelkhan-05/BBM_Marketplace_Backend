// routes/tasks.routes.js
import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { authWriteLimiter } from "../middleware/rateLimiter.js";
import * as C from "../controllers/tasks.controller.js";
import * as R from "../controllers/taskReminders.controller.js";
import { startTaskReminderScheduler } from "../services/taskReminderScheduler.service.js";

startTaskReminderScheduler();

const router = Router();
router.use(requireAuth, C.taskContext);

router.get("/meta", C.getMeta);
router.get("/unread-count", C.unreadSummary);

router.post("/types", authWriteLimiter, C.types.create);
router.patch("/types/:id", authWriteLimiter, C.types.patch);
router.delete("/types/:id", authWriteLimiter, C.types.remove);
router.post("/statuses", authWriteLimiter, C.statuses.create);
router.patch("/statuses/:id", authWriteLimiter, C.statuses.patch);
router.delete("/statuses/:id", authWriteLimiter, C.statuses.remove);

router.get("/", C.listTasks);
router.post("/attachments/sign", authWriteLimiter, C.signDraftAttachment);
router.post("/", authWriteLimiter, C.createTask);

router.get("/:id", C.getTask);
router.patch("/:id", authWriteLimiter, C.patchTask);
router.post("/:id/action", authWriteLimiter, C.actTask);
router.post("/:id/read", C.markRead);
router.post("/:id/entries", authWriteLimiter, C.addEntry);
router.post("/:id/attachments/sign", authWriteLimiter, C.signAttachment);
router.post("/:id/participants", authWriteLimiter, C.addParticipant);
router.delete("/:id/participants/:userId", authWriteLimiter, C.removeParticipant);

router.get("/:id/reminders", R.listReminders);
router.post("/:id/reminders", authWriteLimiter, R.createReminder);
router.patch("/:id/reminders/:reminderId", authWriteLimiter, R.updateReminder);
router.delete("/:id/reminders/:reminderId", authWriteLimiter, R.deleteReminder);

export default router;