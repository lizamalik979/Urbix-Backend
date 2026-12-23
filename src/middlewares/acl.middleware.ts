import { ApiError } from "../utils/ApiError.js";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { UserRole } from "../types/auth.js";

/**
 * Access Control List (ACL) Middleware for 3-Tier Architecture
 * Enforces Role-Based Access Control (RBAC) and Attribute/Ownership-Based Access Control (ABAC).
 */

/**
 * Enforce that the authenticated user possesses one of the allowed roles
 * Usage: authorizeRoles('admin')
 */
export const authorizeRoles = (...allowedRoles: UserRole[]): RequestHandler => {
    return (req: Request, res: Response, next: NextFunction) => {
        const userRole = req.user?.role || req.role;

        if (!req.user || !userRole) {
            throw new ApiError(401, "Authentication required to access this resource");
        }

        if (!allowedRoles.includes(userRole)) {
            throw new ApiError(
                403,
                `Access denied: Role '${userRole}' is not authorized to perform this operation. Required: [${allowedRoles.join(", ")}]`
            );
        }

        next();
    };
};

/**
 * Restrict specific roles from accessing an endpoint
 * Example: restrictRoles(['admin'], "Admins do not shop in consumer carts")
 */
export const restrictRoles = (disallowedRoles: UserRole[], message = "Access denied for this role"): RequestHandler => {
    return (req: Request, res: Response, next: NextFunction) => {
        const userRole = req.user?.role || req.role;

        if (userRole && disallowedRoles.includes(userRole)) {
            throw new ApiError(403, message);
        }

        next();
    };
};

/**
 * Enforce that the user is accessing or modifying ONLY their own profile
 * Superuser (Admin) can access any profile.
 */
export const checkProfileOwnership = (): RequestHandler => {
    return (req: Request, res: Response, next: NextFunction) => {
        const userRole = req.user?.role || req.role;
        const currentUserId = req.user?.id?.toString();
        const targetUserId = req.params.id || req.body?.userId || req.query.userId;

        // Admin can access/modify any profile
        if (userRole === "admin") {
            return next();
        }

        // If target ID is specified and does not match current user, reject
        if (targetUserId && targetUserId.toString() !== currentUserId) {
            throw new ApiError(403, "Access denied: You can only view or modify your own profile");
        }

        next();
    };
};
