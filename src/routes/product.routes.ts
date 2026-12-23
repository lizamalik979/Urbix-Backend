import { Router } from "express";
import { addProducts, listProducts, updateProduct, removeProduct, singleProduct, updateDiscount, getProductInsights, getProductForEdit, getProductStats } from "../controllers/product.controller.js";
import { getProductMarketingReport } from "../controllers/productMarketing.controller.js";
import adminAuth from "../middlewares/adminAuth.js";
import { productIdBody, discountBody } from '../middlewares/schemas.js'
import { bulkUploadProducts, downloadBulkTemplate, exportProductsCsv, csvUpload } from "../controllers/productImport.controller.js";

const router = Router()

// Admin catalog management (bodies are validated inside the controller; images are URLs)
router.route("/add").post(adminAuth, addProducts)
router.route("/update").post(adminAuth, updateProduct)
router.route("/discount").post(adminAuth, discountBody, updateDiscount)
router.route("/remove").post(adminAuth, productIdBody, removeProduct)
router.route("/delete").post(adminAuth, productIdBody, removeProduct)

// CSV bulk import/export: one row per variant (see utils/productCsv.ts). The upload is all or nothing
// (?dryRun=true validates only); rows with a productId from the export update that product
router.route("/bulk-upload").post(adminAuth, csvUpload, bulkUploadProducts)
router.route("/bulk-template").get(adminAuth, downloadBulkTemplate)
router.route("/bulk-export").get(adminAuth, exportProductsCsv)
router.route("/single").post(productIdBody, singleProduct)
router.route("/list").get(listProducts)
// Admin catalogue counts (quick views, categories page)
router.route("/stats").get(adminAuth, getProductStats)

// Product insights (admin only)
router.route("/insights/:productId").get(adminAuth, getProductInsights)
router.route("/insights").post(adminAuth, productIdBody, getProductInsights)

// Marketing report: KPIs vs the previous period, funnel, trend, regions, coupons, timing, cross-sell (admin only)
router.route("/:id/marketing").get(adminAuth, getProductMarketingReport)

// Admin edit form: one product with every field (after the fixed paths above, so it can't shadow them)
router.route("/:id/edit").get(adminAuth, getProductForEdit)

export default router
