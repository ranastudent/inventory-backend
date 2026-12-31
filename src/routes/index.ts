import { Router } from "express";
import { requireAuth } from "../middleware/auth";
import { staffFilter } from "../middleware/staffFilter";
import { categoriesRouter } from "./categories";
import { productsRouter } from "./products";
import { customersRouter, suppliersRouter } from "./parties";
import { purchasesRouter } from "./purchases";
import { salesRouter } from "./sales";
import { paymentsRouter } from "./payments";
import { dashboardRouter } from "./dashboard";
import { reportsRouter } from "./reports";
import { usersRouter } from "./users";
import { activityRouter } from "./activity";

// All business routes require login and are scoped to req.user.businessId.
export const apiRouter = Router();
apiRouter.use(requireAuth);
apiRouter.use(staffFilter);

apiRouter.use("/categories", categoriesRouter);
apiRouter.use("/products", productsRouter);
apiRouter.use("/customers", customersRouter);
apiRouter.use("/suppliers", suppliersRouter);
apiRouter.use("/purchases", purchasesRouter);
apiRouter.use("/sales", salesRouter);
apiRouter.use("/payments", paymentsRouter);
apiRouter.use("/dashboard", dashboardRouter);
apiRouter.use("/reports", reportsRouter);
apiRouter.use("/users", usersRouter);
apiRouter.use("/activity", activityRouter);
