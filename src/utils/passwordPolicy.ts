/**
 * Strength rules for every new password (sign-up, password reset, admin-created accounts).
 * Login doesn't apply them, so accounts made before the rules existed can still sign in.
 */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

const RULES: Array<{ test: (pw: string) => boolean; need: string }> = [
    { test: (pw) => pw.length >= PASSWORD_MIN_LENGTH, need: `at least ${PASSWORD_MIN_LENGTH} characters` },
    { test: (pw) => /[a-z]/.test(pw), need: 'a lowercase letter' },
    { test: (pw) => /[A-Z]/.test(pw), need: 'an uppercase letter' },
    { test: (pw) => /\d/.test(pw), need: 'a number' },
    { test: (pw) => /[^A-Za-z0-9\s]/.test(pw), need: 'a special character (e.g. ! @ # $ %)' },
    { test: (pw) => !/\s/.test(pw), need: 'no spaces' }
];

/** Returns null for a strong password, or one message naming everything it is missing. */
export const passwordStrengthError = (password: string): string | null => {
    if (password.length > PASSWORD_MAX_LENGTH) {
        return `Password must be at most ${PASSWORD_MAX_LENGTH} characters`;
    }
    const missing = RULES.filter((rule) => !rule.test(password)).map((rule) => rule.need);
    if (!missing.length) return null;
    const list = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
    return `Password must have ${list}`;
};
