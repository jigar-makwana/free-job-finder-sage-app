import type { NextFunction, Request, Response } from "express";

/**
 * Wrap an async route handler so rejected promises are forwarded to Express's
 * error middleware instead of becoming unhandled rejections. Express 4 does not
 * do this automatically.
 */
export function asyncHandler<Req extends Request = Request>(
  handler: (req: Req, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Req, res: Response, next: NextFunction): void => {
    handler(req, res, next).catch(next);
  };
}
