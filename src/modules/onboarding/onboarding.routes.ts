import { Request, Response, Router } from "express";
import { rateLimit } from "express-rate-limit";
import { requireAuthentication } from "../auth/auth.middleware.js";
import { OnboardingError, OnboardingService } from "./onboarding.service.js";
import { OnboardingModelProvider, OnboardingProviderUnavailableError } from "./onboarding.provider.js";

const chatRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  keyGenerator: req => req.authenticatedUser!.id,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: { code: "RATE_LIMIT_EXCEEDED", message: "Demasiadas solicitudes. Intente nuevamente más tarde." } }
});

function handleError(res: Response, error: unknown): void {
  if (error instanceof OnboardingError) {
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
  } else if (error instanceof OnboardingProviderUnavailableError) {
    res.status(503).json({ error: { code: "ONBOARDING_PROVIDER_UNAVAILABLE", message: error.message } });
  } else {
    // Nunca enviar al logger global QueryFailedError con contenido del chat.
    throw new Error("No se pudo procesar la configuración de la agenda.");
  }
}

export function createOnboardingRouter(provider?: OnboardingModelProvider): Router {
  const router = Router();
  const service = new OnboardingService(provider);
  router.get("/draft", requireAuthentication(), async (req: Request, res: Response) => {
    // La respuesta contiene una conversación privada del administrador.
    res.set("Cache-Control", "no-store");
    try { res.status(200).json(await service.getDraft(req.authenticatedUser!)); }
    catch (error) { handleError(res, error); }
  });
  router.post("/chat", requireAuthentication(), chatRateLimiter, async (req: Request, res: Response) => {
    try { res.status(200).json(await service.chat(req.authenticatedUser!, req.body)); }
    catch (error) { handleError(res, error); }
  });
  router.post("/confirm", requireAuthentication(), async (req: Request, res: Response) => {
    try { res.status(200).json(await service.confirm(req.authenticatedUser!, req.body)); }
    catch (error) { handleError(res, error); }
  });
  return router;
}
