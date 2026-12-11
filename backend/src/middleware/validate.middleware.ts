import { Request, Response, NextFunction, RequestParamHandler } from 'express';
import { ZodSchema, ZodError } from 'zod';

export function validate(schema: ZodSchema<any>) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      req.body = schema.parse(req.body);
      next();
    } catch (error) {
      if (error instanceof ZodError) {
        return res.status(400).json({
          error: 'Validation Error',
          details: error.errors.map((e) => ({
            field: e.path.join('.'),
            message: e.message,
          })),
        });
      }
      next(error);
    }
  };
}

/** Reject malformed Mongo ObjectId route parameters before Prisma receives them. */
export const validateMongoObjectIdParam: RequestParamHandler = (_req, res, next, value) => {
  if (typeof value !== 'string' || !/^[0-9a-f]{24}$/i.test(value)) {
    return res.status(400).json({ error: 'Invalid ID. Expected a 24-character MongoDB ObjectId.' });
  }
  return next();
};
