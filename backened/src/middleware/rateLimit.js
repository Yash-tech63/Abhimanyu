const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { MongoRateLimitStore } = require("./mongoRateLimitStore");

// ------------------------------------------------------------------
// Central rate-limit configuration.
//
// Auth / OTP limiters use a MongoDB-backed store so the limit is shared
// across every instance (important on Vercel / multiple servers).
// Set RATE_LIMIT_STORE=memory to force the in-process store instead.
// ------------------------------------------------------------------

const useMongoStore = process.env.RATE_LIMIT_STORE !== "memory";

const storeFor = (prefix) =>
    useMongoStore ? new MongoRateLimitStore(prefix) : undefined;

const minutes = (n) => n * 60 * 1000;

const onLimitReached = (req, res) => {
    const retryAfter = Math.ceil(
        (req.rateLimit?.resetTime ? req.rateLimit.resetTime.getTime() - Date.now() : 60_000) / 1000
    );
    res.set("Retry-After", String(Math.max(retryAfter, 1)));
    return res.status(429).json({
        success: false,
        message: "Too many requests. Please try again later.",
        retryAfterSeconds: Math.max(retryAfter, 1),
    });
};

const baseOptions = {
    standardHeaders: "draft-7",
    legacyHeaders: false,
    handler: onLimitReached,
    // Preflight requests should never consume a quota.
    skip: (req) => req.method === "OPTIONS",
};

const createLimiter = (options) =>
    rateLimit({
        ...baseOptions,
        ...options,
    });

const clientIp = (req) =>
    ipKeyGenerator(req.ip || req.socket?.remoteAddress || "unknown");

const normalizeEmail = (req) =>
    typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";

// Per-email limiter only applies when an email was actually supplied;
// otherwise every anonymous request would share one bucket.
const emailKey = (req) => {
    const email = normalizeEmail(req);
    return email ? `email:${email}` : `ip:${clientIp(req)}`;
};

const skipWithoutEmail = (req) => req.method === "OPTIONS" || !normalizeEmail(req);

// ------------------------------------------------------------------
// Global API shield — generous enough for real users, stops floods.
// ------------------------------------------------------------------
const apiLimiter = createLimiter({
    windowMs: minutes(1),
    limit: Number(process.env.API_RATE_LIMIT_PER_MINUTE) || 600,
});

// ------------------------------------------------------------------
// Auth endpoints (brute-force protection)
// ------------------------------------------------------------------
const loginLimiter = createLimiter({
    windowMs: minutes(15),
    limit: 10,
    // Only failed logins should count towards the limit.
    skipSuccessfulRequests: true,
    store: storeFor("auth:login"),
});

const registerLimiter = createLimiter({
    windowMs: minutes(60),
    limit: 10,
    store: storeFor("auth:register"),
});

const googleLoginLimiter = createLimiter({
    windowMs: minutes(15),
    limit: 20,
    store: storeFor("auth:google"),
});

// ------------------------------------------------------------------
// OTP endpoints (abuse / email-bomb protection)
// ------------------------------------------------------------------
const otpSendIpLimiter = createLimiter({
    windowMs: minutes(15),
    limit: 5,
    store: storeFor("otp:send:ip"),
});

const otpSendEmailLimiter = createLimiter({
    windowMs: minutes(15),
    limit: 3,
    keyGenerator: emailKey,
    skip: skipWithoutEmail,
    store: storeFor("otp:send:email"),
});

const otpVerifyIpLimiter = createLimiter({
    windowMs: minutes(15),
    limit: 20,
    store: storeFor("otp:verify:ip"),
});

const otpVerifyEmailLimiter = createLimiter({
    windowMs: minutes(15),
    limit: 10,
    keyGenerator: emailKey,
    skip: skipWithoutEmail,
    store: storeFor("otp:verify:email"),
});

// ------------------------------------------------------------------
// Expensive / abuse-prone endpoints
// ------------------------------------------------------------------
const uploadLimiter = createLimiter({
    windowMs: minutes(60),
    limit: 30,
    store: storeFor("upload"),
});

const writeLimiter = createLimiter({
    windowMs: minutes(1),
    limit: 120,
});

module.exports = {
    apiLimiter,
    loginLimiter,
    registerLimiter,
    googleLoginLimiter,
    otpSendIpLimiter,
    otpSendEmailLimiter,
    otpVerifyIpLimiter,
    otpVerifyEmailLimiter,
    uploadLimiter,
    writeLimiter,
};
