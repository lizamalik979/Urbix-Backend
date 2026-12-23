import { Router } from 'express';
import {
    listCategories,
    getCategoryById,
    createCategory,
    updateCategory,
    deleteCategory,
    listSubCategories,
    getSubCategoryById,
    createSubCategory,
    updateSubCategory,
    deleteSubCategory
} from '../controllers/category.controller.js';
import adminAuth from '../middlewares/adminAuth.js';
import { authorizeRoles } from '../middlewares/acl.middleware.js';
import {
    categoryCreateBody,
    categoryUpdateBody,
    categoryDeleteBody,
    subCategoryCreateBody,
    subCategoryUpdateBody
} from '../middlewares/schemas.js';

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

// Sub-categories of one category
router.route('/:id/subcategories')
    .get(listSubCategories)
    .post(adminOnlyGuard, subCategoryCreateBody, createSubCategory);

router.route('/:id/subcategories/:subId')
    .get(getSubCategoryById)
    .put(adminOnlyGuard, subCategoryUpdateBody, updateSubCategory)
    .delete(adminOnlyGuard, deleteSubCategory);

export default router;
