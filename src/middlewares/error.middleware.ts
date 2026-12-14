import type { ErrorRequestHandler } from 'express'

// The error shapes this handler recognises (ApiError, Mongo, Mongoose, Multer, JWT)
interface HandledError {
    statusCode?: number;
    message?: string;
    name?: string;
    code?: number | string;
    keyValue?: Record<string, unknown>;
    errors?: Record<string, { message: string }> | unknown[];
    path?: string;
}

export const errorMiddleware: ErrorRequestHandler = (error, req, res, next) => {
    const err = error as HandledError;
    let statusCode = err.statusCode || 500;
    let message = err.message || "Something went wrong";

    // MongoDB Duplicate Key Error (E11000)
    if (err.code === 11000) {
        statusCode = 409;
        const field = Object.keys(err.keyValue || {})[0] || "Field";
        message = `${field.charAt(0).toUpperCase() + field.slice(1)} already exists`;
    }

    // Mongoose Validation Error
    else if (err.name === 'ValidationError') {
        statusCode = 400;
        message = Object.values((err.errors || {}) as Record<string, { message: string }>).map(val => val.message).join(', ');
    }

    // Invalid MongoDB ObjectId (CastError)
    else if (err.name === 'CastError') {
        statusCode = 400;
        message = `Resource not found. Invalid: ${err.path}`;
    }

    // JWT Errors
    else if (err.name === 'JsonWebTokenError') {
        statusCode = 401;
        message = "Invalid token. Please authenticate again.";
    } else if (err.name === 'TokenExpiredError') {
        statusCode = 401;
        message = "Session expired. Please log in again.";
    }

    // Image upload limits (multer)
    else if (err.name === 'MulterError') {
        statusCode = 400;
        const limits: Record<string, string> = {
            LIMIT_FILE_SIZE: "Each image must be 5 MB or smaller",
            LIMIT_FILE_COUNT: "Too many images in one upload (max 10)",
            LIMIT_UNEXPECTED_FILE: "Unexpected file field; send images in the \"images\" field",
        };
        message = limits[String(err.code)] || message;
    }

    // Mongoose Buffering / Disconnected Timeout
    else if (err.name === 'MongooseError' && err.message?.includes('buffering timed out')) {
        statusCode = 503;
        message = "Database connection unavailable. Please verify MONGODB_URI in backend/.env";
    }

    // Unexpected errors: log the detail server-side, never leak internals to clients in production
    if (statusCode >= 500) {
        console.error(err);
        if (process.env.NODE_ENV === 'production' && !err.statusCode) {
            message = "Internal server error";
        }
    }

    // Field-level problems (e.g. product variant validation) so clients can show each under its field
    const details = Array.isArray(err.errors) && err.errors.length > 0 ? { errors: err.errors } : {};

    return res.status(statusCode).json({
        statusCode,
        success: false,
        message,
        data: {},
        ...details
    });
};