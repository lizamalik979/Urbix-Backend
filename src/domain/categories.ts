/**
 * Slugify utility helper
 */
export const slugify = (text: string = ''): string => {
    return text
        .toString()
        .toLowerCase()
        .trim()
        .replace(/[^\w\s-]/g, '')   // Remove invalid chars
        .replace(/[\s_-]+/g, '-')    // Swap whitespace/underscores for single hyphen
        .replace(/^-+|-+$/g, '');    // Trim leading/trailing hyphens
};
