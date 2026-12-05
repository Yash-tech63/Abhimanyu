// ------------------------------------------------------------------
// Small, dependency-free security helpers.
// ------------------------------------------------------------------

const MAX_DEPTH = 12;

const isPlainObject = (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;

/**
 * Recursively removes MongoDB operator keys ($gt, $ne, ...) and dotted
 * keys from a value. This blocks classic NoSQL-injection payloads such
 * as { "email": { "$ne": null } }.
 *
 * Mutates in place (safe for req.body / req.params).
 */
const sanitizeObject = (value, depth = 0) => {
    if (depth > MAX_DEPTH || value === null || typeof value !== "object") {
        return value;
    }

    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
            value[i] = sanitizeObject(value[i], depth + 1);
        }
        return value;
    }

    for (const key of Object.keys(value)) {
        if (key.startsWith("$") || key.includes(".")) {
            delete value[key];
            continue;
        }

        const child = value[key];
        const childKeyCount = isPlainObject(child) ? Object.keys(child).length : 0;
        const sanitizedChild = sanitizeObject(child, depth + 1);
        value[key] = sanitizedChild;

        // If the object only contained dangerous keys, drop it entirely so
        // downstream validation sees a missing value instead of `{}`.
        if (
            childKeyCount > 0 &&
            isPlainObject(sanitizedChild) &&
            Object.keys(sanitizedChild).length === 0
        ) {
            delete value[key];
        }
    }

    return value;
};

/** True when a value contains a MongoDB operator / dotted key anywhere. */
const containsDangerousKeys = (value, depth = 0) => {
    if (depth > MAX_DEPTH || value === null || typeof value !== "object") {
        return false;
    }
    if (Array.isArray(value)) {
        return value.some((item) => containsDangerousKeys(item, depth + 1));
    }
    return Object.keys(value).some(
        (key) =>
            key.startsWith("$") ||
            key.includes(".") ||
            containsDangerousKeys(value[key], depth + 1)
    );
};

/**
 * Express middleware: strips operator keys from the JSON body and route
 * params, and rejects query strings that smuggle objects/operators.
 */
const sanitizeRequest = (req, res, next) => {
    try {
        if (req.body && typeof req.body === "object") {
            sanitizeObject(req.body);
        }

        if (req.params && typeof req.params === "object") {
            sanitizeObject(req.params);
        }

        // In Express 5 req.query is a getter (re-parsed on access), so we
        // validate it instead of mutating it.
        if (containsDangerousKeys(req.query)) {
            return res.status(400).json({
                success: false,
                message: "Invalid request parameters",
            });
        }
    } catch {
        return res.status(400).json({
            success: false,
            message: "Invalid request parameters",
        });
    }

    return next();
};

/**
 * Warn loudly (but don't crash the app) when the JWT secret is missing,
 * short, or still the sample value. Short secrets are brute-forceable.
 */
const checkSecurityConfig = () => {
    const secret = process.env.JWT_SECRET || "";
    const looksLikePlaceholder = /change|placeholder|your_fallback|example|secret_key/i.test(secret);

    if (!secret || secret.length < 32 || looksLikePlaceholder) {
        console.warn(
            "[SECURITY WARNING] JWT_SECRET is missing, shorter than 32 characters, " +
            "or still a placeholder. Generate one with:\n" +
            "  node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\""
        );
    }

    if (!process.env.OTP_SECRET) {
        console.warn(
            "[SECURITY WARNING] OTP_SECRET is not set; falling back to JWT_SECRET for OTP hashing."
        );
    }
};

module.exports = {
    sanitizeRequest,
    checkSecurityConfig,
    sanitizeObject,
    containsDangerousKeys,
    isPlainObject,
};
