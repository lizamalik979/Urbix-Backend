import type { ErrorRequestHandler } from 'express'
import { duplicateKeyName, isDbUnavailable } from '../db/errors.js'
import { UNIQUE_KEY_FIELDS } from '../db/schema/index.js'

// The error shapes this handler recognises (ApiError, MySQL, Multer, JWT)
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

    const mysqlDuplicateKey = duplicateKeyName(error);

    // MySQL duplicate entry (1062): name the field like the MongoDB E11000 message did
    if (mysqlDuplicateKey !== null) {
        statusCode = 409;
        const field = UNIQUE_KEY_FIELDS[mysqlDuplicateKey] || "Field";
        message = `${field.charAt(0).toUpperCase() + field.slice(1)} already exists`;
    }

    // MySQL unreachable or refusing connections
    else if (isDbUnavailable(error)) {
        statusCode = 503;
        message = "Database connection unavailable. Please try again shortly.";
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