import express from 'express'
import cors from 'cors'
import { errorMiddleware } from './middlewares/error.middleware.js'
import { sanitizeInputs } from './middlewares/validator.middleware.js'
import { apiLimiter } from './middlewares/rateLimiter.middleware.js'
import { ApiError } from './utils/ApiError.js'
import userRoutes from './routes/user.routes.js'
import productRoutes from './routes/product.routes.js'
import cartRoutes from './routes/cart.routes.js'
import orderRoutes from './routes/order.routes.js'
import paymentRoutes from './routes/payment.routes.js'
import categoryRoutes from './routes/category.routes.js'
import reviewRoutes from './routes/review.routes.js'
import newsletterRoutes from './routes/newsletter.routes.js'
import uploadRoutes from './routes/upload.routes.js'
import contentRoutes from './routes/content.routes.js'
import assistantRoutes from './routes/assistant.routes.js'
import { checkout } from './controllers/order.controller.js'
import { paymentWebhook } from './controllers/webhook.controller.js'
import authUser from './middlewares/auth.js'
import { restrictRoles } from './middlewares/acl.middleware.js'
import { checkoutLimiter } from './middlewares/rateLimiter.middleware.js'
import { verifyWebhookSignature } from './middlewares/paymentVerification.middleware.js'
import { checkoutBody } from './middlewares/schemas.js'
import cookieParser from 'cookie-parser'

const app = express()

app.disable('x-powered-by')
// Behind Vercel/NGINX/Render the client IP arrives in X-Forwarded-For; needed for per-IP rate limiting
app.set('trust proxy', 1)

// Only the storefront and admin panel may make credentialed cross-origin calls.
// Extra origins (e.g. preview deployments) can be supplied as a comma-separated CORS_ORIGINS.
const allowedOrigins = new Set(
    [process.env.FRONTEND_URL, process.env.ADMIN_URL, process.env.BACKEND_URL, ...(process.env.CORS_ORIGINS || '').split(',')]
        .map(origin => origin?.trim().replace(/\/+$/, ''))
        .filter(Boolean)
)
const isDev = process.env.NODE_ENV !== 'production'

// This API's own origin as the browser sees it (X-Forwarded-Proto is honoured via `trust proxy`)
const ownOrigin = (req: express.Request): string => `${req.protocol}://${req.get('host') || ''}`

app.use(cors((req, callback) => {
    const origin = req.headers.origin
    const options = { credentials: true, methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"] }
    if (
        // Server-to-server calls (webhooks, curl) send no Origin header
        !origin
        || allowedOrigins.has(origin)
        // Same-origin requests aren't cross-origin at all, e.g. the review confirmation page served by
        // this API posting its form back to it; this works without BACKEND_URL being set
        || origin === ownOrigin(req as express.Request)
        || (isDev && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
    ) {
        return callback(null, { ...options, origin: true })
    }
    return callback(new ApiError(403, `Origin ${origin} is not allowed by CORS`))
}))

// Gateway webhooks: registered before every body parser so the signature is checked against the exact
// bytes received (express.raw leaves req.body as a Buffer). Deliberately not rate limited: they are
// signature-verified, and dropping a gateway retry would lose a payment update.
// The gateway dashboards should point at <BACKEND_URL>/webhook; the other two paths are aliases.
app.post(
    ['/webhook', '/api/v1/order/webhook', '/api/v1/payment/webhook'],
    express.raw({ type: () => true, limit: '1mb' }),
    verifyWebhookSignature,
    paymentWebhook
)

// Product forms carry a long description plus up to 10 image URLs, more than the 16kb default allows
app.use(['/api/v1/product/add', '/api/v1/product/update'], express.json({ limit: '100kb' }))

// Request pipeline: CORS → body parsing → NoSQL sanitizer → rate limits → routes
app.use(express.json({ limit: "16kb" }))
app.use(express.urlencoded({
    extended: true,
    limit: "16kb"
}))
app.use(cookieParser())

// Drop MongoDB operator keys ($...) and dotted keys from all input
app.use(sanitizeInputs)

app.get("/", (req, res) => {
  res.send("Urbix eCommerce API is running...");
});

// General rate limit for the API and the root checkout route (webhooks are registered above, unlimited)
app.use('/api', apiLimiter)

const buyerOnlyGuard = [authUser, restrictRoles(['admin'], "Admins do not place consumer orders")];

// Root checkout route (same handler as /api/v1/order/checkout)
app.post('/checkout', apiLimiter, buyerOnlyGuard, checkoutLimiter, checkoutBody, checkout);

// Credential-specific limits (login, register, 2FA, newsletter) live on their routes
app.use('/api/v1/user', userRoutes)
app.use('/api/v1/product', productRoutes)
app.use('/api/v1/cart', cartRoutes)
app.use('/api/v1/order', orderRoutes)
app.use('/api/v1/payment', paymentRoutes)
app.use('/api/v1/category', categoryRoutes)
app.use('/api/v1/review', reviewRoutes)
app.use('/api/v1/newsletter', newsletterRoutes)
app.use('/api/v1/upload', uploadRoutes)
app.use('/api/v1/content', contentRoutes)
app.use('/api/v1/assistant', assistantRoutes)

// 404 Catch-all for undefined routes
app.use((req, res, next) => {
    next(new ApiError(404, `Route ${req.method} ${req.originalUrl} not found`));
});

app.use(errorMiddleware)

export { app }
