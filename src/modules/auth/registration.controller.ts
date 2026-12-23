import { Request, Response } from "express";
import {
  InvalidRegistrationInputError,
  RegistrationConflictError,
  RegistrationService
} from "./registration.service.js";

export class RegistrationController {
  constructor(private readonly service = new RegistrationService()) {}

  register = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await this.service.register(req.body);
      res.status(201).json(result);
    } catch (error) {
      if (error instanceof InvalidRegistrationInputError) {
        res.status(400).json({
          error: { code: "INVALID_REQUEST", message: error.message }
        });
        return;
      }
      if (error instanceof RegistrationConflictError) {
        res.status(409).json({
          error: { code: "REGISTRATION_CONFLICT", message: error.message }
        });
        return;
      }
      throw error;
    }
  };
}
