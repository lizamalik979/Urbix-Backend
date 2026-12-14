import mongoose, { type HydratedDocumentFromSchema } from 'mongoose'

const attributeSchema = new mongoose.Schema({
   name: { type: String, required: true, trim: true },
   values: [{ type: String, required: true, trim: true }]
}, { _id: false });

// Links one attribute value (e.g. Color = "Silver Gray") to one of the product's image URLs
const variantImageSchema = new mongoose.Schema({
   attribute: { type: String, required: true, trim: true },
   value: { type: String, required: true, trim: true },
   image: { type: String, required: true, trim: true }
}, { _id: false });

const variantPriceSchema = new mongoose.Schema({
   attribute: { type: String, required: true, trim: true },
   value: { type: String, required: true, trim: true },
   priceDelta: { type: Number, required: true }
}, { _id: false });

const variantOptionSchema = new mongoose.Schema({
   name: { type: String, required: true, trim: true },
   value: { type: String, required: true, trim: true }
}, { _id: false });

const variantSpecSchema = new mongoose.Schema({
   key: { type: String, required: true, trim: true },
   value: { type: String, trim: true, default: '' }
}, { _id: false });

const variantDimensionsSchema = new mongoose.Schema({
   length: { type: Number, min: 0, default: null },
   width: { type: Number, min: 0, default: null },
   height: { type: Number, min: 0, default: null }
}, { _id: false });

// Per 100 g (or 100 ml); every value is optional
const variantNutritionSchema = new mongoose.Schema({
   energyKcal: { type: Number, min: 0, default: null },
   protein: { type: Number, min: 0, default: null },
   carbohydrates: { type: Number, min: 0, default: null },
   sugar: { type: Number, min: 0, default: null },
   fat: { type: Number, min: 0, default: null },
   saturatedFat: { type: Number, min: 0, default: null },
   sodium: { type: Number, min: 0, default: null }
}, { _id: false });

/**
 * Product-level specifications shared by every variant (food & beverage details shown on the product page).
 * Every field is optional; validation lives in the product controller (cleanSpecifications).
 */
const productSpecificationsSchema = new mongoose.Schema({
   // Net weight / volume of the pack, e.g. 500 + 'g'
   weight: { type: Number, min: 0, default: null },
   weightUnit: { type: String, enum: ['g', 'kg', 'ml', 'l', 'pcs'], default: 'g' },
   // How many people it serves, as shown to shoppers, e.g. "2-3 people"
   servings: { type: String, trim: true, default: '' },
   // e.g. "6 months from the date of packaging"
   shelfLife: { type: String, trim: true, default: '' },
   // In label order, e.g. ["Wheat flour", "Sugar", "Cocoa (5%)"]
   ingredients: { type: [String], default: [] },
   // Bullet points, e.g. ["High in protein", "No added preservatives"]
   benefits: { type: [String], default: [] }
}, { _id: false });

/**
 * One purchasable combination of option values (e.g. Weight = "150g" + Flavour = "Masala"), stored as a
 * complete product record: its own pricing, tax, inventory, photos, shipping, specs and content overrides.
 * When a product has variants, each variant's own fields win over the product-level ones; combinations that
 * aren't listed, and variants that aren't active, can't be bought. Validation lives in utils/productVariants.ts,
 * pricing in utils/variantPricing.ts.
 */
const variantSchema = new mongoose.Schema({
   // ---- Identity ----
   // One entry per product attribute, in attribute order (drafts may leave some out)
   options: { type: [variantOptionSchema], default: [] },
   // Option values joined with " / ": the cart key and the order line's `size`
   label: { type: String, trim: true, default: '' },
   title: { type: String, trim: true, default: '' },
   // Unique across the whole catalogue (checked by the product controller)
   sku: { type: String, trim: true, default: '' },
   // EAN / UPC
   barcode: { type: String, trim: true, default: '' },
   // Only active variants can be bought; drafts may be incomplete; hidden ones are kept but not sold
   status: { type: String, enum: ['active', 'draft', 'hidden'], default: 'active' },
   // Exactly one variant per product is the default (preselected on the storefront)
   isDefault: { type: Boolean, default: false },
   position: { type: Number, min: 0, default: 0 },

   // ---- Media ----
   // Subset of the product's image URLs, in display order; the first is the variant's cover
   images: { type: [String], default: [] },

   // ---- Pricing & tax ----
   // The selling price. Kept under its original name because carts, checkout and the storefront read it.
   // Without an MRP the product discount still applies on top of it (the original rule); with an MRP the
   // shopper pays exactly this. Null only for incomplete drafts.
   price: { type: Number, min: 0, default: null },
   mrp: { type: Number, min: 0, default: null },
   costPrice: { type: Number, min: 0, default: null },
   // Derived from mrp and price on save (0 without an MRP)
   discountPercent: { type: Number, min: 0, max: 100, default: 0 },
   gstRate: { type: Number, enum: [0, 5, 12, 18, 28, null], default: null },
   hsnCode: { type: String, trim: true, default: '' },
   priceIncludesTax: { type: Boolean, default: true },

   // ---- Inventory ----
   stock: { type: Number, required: true, min: 0, default: 0 },
   lowStockThreshold: { type: Number, min: 0, default: 5 },
   trackInventory: { type: Boolean, default: true },
   allowBackorder: { type: Boolean, default: false },
   minOrderQty: { type: Number, min: 1, default: 1 },
   maxOrderQty: { type: Number, min: 1, default: null },
   warehouse: { type: String, trim: true, default: '' },

   // ---- Shipping / package ----
   netWeight: { type: Number, min: 0, default: null },
   netWeightUnit: { type: String, enum: ['g', 'kg', 'ml', 'l', 'pcs'], default: 'g' },
   // Grams, packed
   shippingWeight: { type: Number, min: 0, default: null },
   // Centimetres
   dimensions: { type: variantDimensionsSchema, default: () => ({}) },
   packSize: { type: Number, min: 1, default: null },

   // ---- Content overrides (empty = use the product's) ----
   shortDescription: { type: String, trim: true, default: '' },
   highlights: { type: [String], default: [] },

   // ---- Specifications & nutrition ----
   specs: { type: [variantSpecSchema], default: [] },
   nutrition: { type: variantNutritionSchema, default: () => ({}) }
}, { _id: false });

const productSchema = new mongoose.Schema({
   name: { type: String, required: true, trim: true, index: true, maxlength: 200 },
   description: { type: String, default: '', maxlength: 5000 },
   price: { type: Number, required: true, min: 0, index: true },
   image: { type: Array, required: true },
   category: { type: String, required: true, index: true },
   // Dynamic attributes array replacing static apparel sizes
   attributes: {
      type: [attributeSchema],
      default: []
   },
   variantImages: {
      type: [variantImageSchema],
      default: []
   },
   // Price adjustment per attribute value (e.g. Size = "XL" → +20); see utils/variantPricing.js
   variantPrices: {
      type: [variantPriceSchema],
      default: []
   },
   // Per-combination records, in display order. When non-empty, `price` holds the cheapest active variant's
   // selling price and `stock` the sum of variant stock, and variantPrices / variantImages / sizeStock are unused.
   variants: {
      type: [variantSchema],
      default: []
   },
   // Same for every variant (weight, servings, shelf life, ingredients, benefits)
   specifications: {
      type: productSpecificationsSchema,
      default: () => ({})
   },
   // Backward compatibility for existing records
   sizes: { type: Array, default: [] },
   stock: { type: Number, default: 50, min: 0, index: true },
   sizeStock: { type: Map, of: Number, default: {} },
   bestseller: { type: Boolean, default: false, index: true },
   date: { type: Number, required: true, index: true },
   discount: { type: Number, default: 0, min: 0, max: 100 },
   ratingAverage: { type: Number, default: 0, min: 0, max: 5 },
   ratingCount: { type: Number, default: 0 }
}, { timestamps: true })

// Text index for full-text search
productSchema.index({ name: 'text', description: 'text', category: 'text' })

// Compound index for category and price range queries
productSchema.index({ category: 1, price: 1 })
productSchema.index({ "attributes.name": 1, "attributes.values": 1 })
productSchema.index({ date: -1 })
// SKU lookups for the catalogue-wide uniqueness check
productSchema.index({ "variants.sku": 1 })

export const Product = mongoose.model('Product',productSchema)
export type ProductDocument = HydratedDocumentFromSchema<typeof productSchema>
