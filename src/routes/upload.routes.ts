import { Router } from 'express';
import multer from 'multer';
import adminAuth from '../middlewares/adminAuth.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { uploadImages } from '../utils/mediaStorage.js';

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB per image
const MAX_FILES = 10;                   // a product holds at most 10 images

// Files stay in memory: they are only relayed to Hostinger, and serverless hosts have no lasting disk
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_SIZE, files: MAX_FILES, fields: 0 },
});

const router = Router();

/**
 * POST /api/v1/upload/images  (admin, multipart/form-data, field "images", 1–10 files)
 * → { data: { urls: string[] } }, in the same order as the files were sent.
 * The admin then sends these URLs as `images` to /product/add or /product/update.
 */
router.post(
    '/images',
    adminAuth,
    upload.array('images', MAX_FILES),
    asyncHandler(async (req, res) => {
        const files = (req.files as Express.Multer.File[] | undefined) || [];
        if (files.length === 0) throw new ApiError(400, 'Attach at least one image in the "images" field');
        const urls = await uploadImages(files);
        res.status(200).json(new ApiResponse(200, { urls }, 'Images uploaded'));
    })
);

export default router;
