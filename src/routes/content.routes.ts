import { Router } from 'express';
import { getContent, updateContent } from '../controllers/content.controller.js';
import adminAuth from '../middlewares/adminAuth.js';
import { authorizeRoles } from '../middlewares/acl.middleware.js';

const router = Router();

// Storefront copy is public to read; only admins can change it
router.route('/:key')
    .get(getContent)
    .put(adminAuth, authorizeRoles('admin'), updateContent);

export default router;
