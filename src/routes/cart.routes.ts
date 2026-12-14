import { Router } from 'express'
import { addToCart, updateCart, getUserCart } from '../controllers/cart.controller.js'
import authUser from '../middlewares/auth.js'
import { restrictRoles } from '../middlewares/acl.middleware.js'
import { cartAddBody, cartUpdateBody } from '../middlewares/schemas.js'

const router = Router()

// Cart ACL: Restricted to Buyers (Customers) only. Admins do not have a cart.
const cartGuard = [authUser, restrictRoles(['admin'], "Admins do not participate in consumer shopping carts")];

router.route('/get').post(cartGuard, getUserCart)
router.route('/add').post(cartGuard, cartAddBody, addToCart)
router.route('/update').post(cartGuard, cartUpdateBody, updateCart)

export default router
