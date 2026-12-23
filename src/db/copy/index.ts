/** The copy areas, in the order the runner copies them (src/scripts/copyMongoToMysql.ts). */
import type { CopyArea } from './framework.js';
import { usersArea } from './users.js';
import { productsArea } from './products.js';
import { catalogArea } from './catalog.js';
import { commerceArea } from './commerce.js';

export const AREAS: readonly CopyArea[] = [usersArea, productsArea, catalogArea, commerceArea];

/** MongoDB collections that are deliberately not copied (the removed shopping assistant's data). */
export const NOT_COPIED: readonly string[] = ['chatsessions', 'productembeddings'];
