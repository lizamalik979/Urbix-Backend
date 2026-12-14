import { asyncHandler } from '../utils/asyncHandler.js'
import { ApiError } from '../utils/ApiError.js'
import { resolveRequestUser } from './auth.js'

/**
 * Admin panel guard: the account (looked up in the database, not the token) must be an admin.
 */
const adminAuth = asyncHandler(async (req, res, next) => {
    const { user, error } = await resolveRequestUser(req, { preferAdmin: true });
    if (error) {
        if (error.message === "First You Have To Login") throw new ApiError(401, "Admin Not Logged In");
        throw error;
    }

    if (user.role !== 'admin') {
        throw new ApiError(403, "Access denied: Admin role required");
    }

    req.user = user;
    req.role = user.role;
    if (!req.body) req.body = {};
    next();
});

export default adminAuth;
