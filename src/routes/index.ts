import { Router } from "express";
import { requireAuth } from "../middleware/auth";

// All business routes require login. Feature routers are mounted here phase by phase.
export const apiRouter = Router();
apiRouter.use(requireAuth);
