import type { NextFunction, Request, RequestHandler, Response } from 'express'

export const asyncHandler = (
    requestHandler: (req: Request, res: Response, next: NextFunction) => unknown
): RequestHandler => {
    return (req,res,next) => {
        Promise.resolve(requestHandler(req,res,next))
        .catch((err)=> next(err))
    }
}
