import { Router } from 'express';
import {
    listCategories,
    getCategoryById,
    createCategory,
    updateCategory,
    deleteCategory
} from '../controllers/category.controller.js';
import adminAuth from '../middlewares/adminAuth.js';
import { authorizeRoles } from '../middlewares/acl.middleware.js';
import { categoryCreateBody, categoryUpdateBody, categoryDeleteBody } from '../middlewares/schemas.js';

const router = Router();

// Only admins can change the catalog taxonomy
const adminOnlyGuard = [adminAuth, authorizeRoles('admin')];

router.route('/')
    .get(listCategories)
    .post(adminOnlyGuard, categoryCreateBody, createCategory);

// Backward-compatible aliases
router.route('/list').get(listCategories);
router.route('/add').post(adminOnlyGuard, categoryCreateBody, createCategory);
router.route('/update').post(adminOnlyGuard, categoryUpdateBody, updateCategory);
router.route('/update/:id').put(adminOnlyGuard, categoryUpdateBody, updateCategory);
router.route('/delete').post(adminOnlyGuard, categoryDeleteBody, deleteCategory);

router.route('/:id')
    .get(getCategoryById)
    .put(adminOnlyGuard, categoryUpdateBody, updateCategory)
    .delete(adminOnlyGuard, deleteCategory);

export default router;
