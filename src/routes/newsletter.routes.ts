import { Router } from 'express'
import { NewsletterSubscriber } from '../models/newsletter.model.js'
import { ApiResponse } from '../utils/ApiResponse.js'
import { asyncHandler } from '../utils/asyncHandler.js'
import { newsletterLimiter } from '../middlewares/rateLimiter.middleware.js'
import { newsletterBody } from '../middlewares/schemas.js'

const router = Router()

// Public: subscribe an email to offers. Re-subscribing is a no-op so it can't be used to probe who is subscribed.
router.route('/subscribe').post(newsletterLimiter, newsletterBody, asyncHandler(async (req, res) => {
    const { email } = req.body

    await NewsletterSubscriber.updateOne(
        { email },
        { $setOnInsert: { email, source: 'storefront' } },
        { upsert: true }
    )

    res.status(200).json(new ApiResponse(200, null, "You're subscribed. Watch your inbox for offers."))
}))

export default router
