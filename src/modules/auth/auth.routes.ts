import { Router } from "express";
import { AuthController } from "./auth.controller.js";
import { RegistrationController } from "./registration.controller.js";
import { authRateLimiter, registrationRateLimiter } from "../../middleware/rate-limit.js";

export const createAuthRouter = (
  authController = new AuthController(),
  registrationController = new RegistrationController()
): Router => {
  const router = Router();

  router.post("/register", registrationRateLimiter, registrationController.register);
  router.post("/login", authRateLimiter, authController.login);

  return router;
};
