import mongoose, { type HydratedDocumentFromSchema, type Types } from 'mongoose';

const reviewSchema = new mongoose.Schema({
    productId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Product',
        required: true,
        index: true
    },
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    userName: {
        type: String,
        required: true,
        trim: true,
        maxlength: 100
    },
    rating: {
        type: Number,
        required: true,
        min: 1,
        max: 5
    },
    title: {
        type: String,
        default: '',
        trim: true,
        maxlength: 120
    },
    comment: {
        type: String,
        required: true,
        trim: true,
        maxlength: 2000
    },
    verifiedPurchase: {
        type: Boolean,
        default: false
    },
    // Review Approval Workflow
    status: {
        type: String,
        enum: ['pending', 'approved', 'rejected'],
        default: 'pending',
        index: true
    },
    isApproved: {
        type: Boolean,
        default: false,
        index: true
    },
    // SHA-256 of the one-time email moderation token (the plain token only exists in the email)
    approvalToken: {
        type: String,
        index: true,
        select: false // must never reach API responses
    },
    approvalTokenExpiresAt: {
        type: Date,
        select: false
    },
    approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    },
    approvedByEmail: {
        type: String,
        default: ''
    },
    approvedAt: {
        type: Date
    },
    rejectionReason: {
        type: String,
        default: '',
        trim: true,
        maxlength: 500
    }
}, {
    timestamps: true,
    statics: {
        // Recalculate average rating & review count on the Product
        // Strictly counts ONLY approved reviews
        async calculateProductRating(productId: Types.ObjectId | string) {
            try {
                const stats = await this.aggregate<{ ratingCount: number; ratingAverage: number }>([
                    {
                        $match: {
                            productId: new mongoose.Types.ObjectId(productId),
                            $or: [
                                { status: 'approved' },
                                { isApproved: true }
                            ]
                        }
                    },
                    {
                        $group: {
                            _id: "$productId",
                            ratingCount: { $sum: 1 },
                            ratingAverage: { $avg: "$rating" }
                        }
                    }
                ]);

                if (stats.length > 0) {
                    await mongoose.model('Product').findByIdAndUpdate(productId, {
                        ratingCount: stats[0].ratingCount,
                        ratingAverage: Math.round(stats[0].ratingAverage * 10) / 10
                    });
                } else {
                    await mongoose.model('Product').findByIdAndUpdate(productId, {
                        ratingCount: 0,
                        ratingAverage: 0
                    });
                }
            } catch (error) {
                console.error("Error updating product rating average:", (error as Error).message);
            }
        }
    }
});

// Prevent duplicate reviews from the same user for the same product
reviewSchema.index({ productId: 1, userId: 1 }, { unique: true });
// Ends with _id to match the newest-first sort's tiebreaker (supersedes productId_1_createdAt_-1)
reviewSchema.index({ productId: 1, createdAt: -1, _id: -1 });
reviewSchema.index({ productId: 1, status: 1 });

reviewSchema.post("save", async function() {
    await Review.calculateProductRating(this.productId);
});

reviewSchema.post("findOneAndDelete", async function(doc: ReviewDocument | null) {
    if (doc) {
        await Review.calculateProductRating(doc.productId);
    }
});

reviewSchema.post("deleteOne", { document: true, query: false }, async function() {
    await Review.calculateProductRating(this.productId);
});

export const Review = mongoose.model('Review', reviewSchema);
export type ReviewDocument = HydratedDocumentFromSchema<typeof reviewSchema>;
