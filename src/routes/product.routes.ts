import { Router } from "express";
import { addProducts, listProducts, updateProduct, removeProduct, singleProduct, updateDiscount, getProductInsights } from "../controllers/product.controller.js";
import adminAuth from "../middlewares/adminAuth.js";
import { productIdBody, discountBody } from '../middlewares/schemas.js'

const router = Router()

// Admin catalog management (bodies are validated inside the controller; images are URLs)
router.route("/add").post(adminAuth, addProducts)
router.route("/update").post(adminAuth, updateProduct)
router.route("/discount").post(adminAuth, discountBody, updateDiscount)
router.route("/remove").post(adminAuth, productIdBody, removeProduct)
router.route("/delete").post(adminAuth, productIdBody, removeProduct)
router.route("/single").post(productIdBody, singleProduct)
router.route("/list").get(listProducts)

// Product insights (admin only)
router.route("/insights/:productId").get(adminAuth, getProductInsights)
router.route("/insights").post(adminAuth, productIdBody, getProductInsights)

export default router
