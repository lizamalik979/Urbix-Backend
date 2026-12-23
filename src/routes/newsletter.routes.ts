import { Router } from 'express'
import { sql } from 'drizzle-orm'
import { db } from '../db/pool.js'
import { newsletterSubscribers } from '../db/schema/catalog.js'
import { ApiResponse } from '../utils/ApiResponse.js'
import { asyncHandler } from '../utils/asyncHandler.js'
import { newsletterLimiter } from '../middlewares/rateLimiter.middleware.js'
import { newsletterBody } from '../middlewares/schemas.js'

const router = Router()

// Public: subscribe an email to offers. Re-subscribing is a no-op so it can't be used to probe who is subscribed.
router.route('/subscribe').post(newsletterLimiter, newsletterBody, asyncHandler(async (req, res) => {
    // Trimmed and lowercased by the validator
    const { email } = req.body

    // The unique email index turns a repeat into a no-op (the existing row is left as it is)
    await db
        .insert(newsletterSubscribers)
        .values({ email, source: 'storefront' })
        .onDuplicateKeyUpdate({ set: { _id: sql`${newsletterSubscribers._id}` } })

    res.status(200).json(new ApiResponse(200, null, "You're subscribed. Watch your inbox for offers."))
}))

export default router
