const cors = require("cors");

// Base origins always permitted (local Vite/dev + production Vercel frontend).
const DEFAULT_ALLOWED_ORIGINS = [
    "https://fronted-vznl.vercel.app",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
];

// Merge env-configured origins instead of overwriting defaults so setting
// CLIENT_URL or FRONTEND_URL never accidentally locks out local dev or primary prod.
const parseEnvOrigins = () => {
    const raw = [
        process.env.CLIENT_URL,
        process.env.FRONTEND_URL,
        process.env.ALLOWED_ORIGINS,
    ]
        .filter(Boolean)
        .join(",");

    return raw
        .split(",")
        .map((origin) => origin.trim().replace(/\/+$/, ""))
        .filter(Boolean);
};

const allowedOriginsSet = new Set([
    ...DEFAULT_ALLOWED_ORIGINS,
    ...parseEnvOrigins(),
]);

// Allow legitimate Vercel preview deployments for this project only
// (never wildcard all *.vercel.app domains).
const VERCEL_PREVIEW_PATTERNS = [
    /^https:\/\/fronted(?:-[a-z0-9-]+)+\.vercel\.app$/i,
    /^https:\/\/abhimanyu(?:-[a-z0-9-]+)+\.vercel\.app$/i,
];

const LOCAL_DEV_ORIGIN_PATTERN =
    /^http:\/\/(localhost|127\.0\.0\.1):(5173|3000|8080)$/i;

const isOriginAllowed = (origin) => {
    // Allow non-browser clients (curl, health checks, server-to-server)
    if (!origin) return true;

    const normalized = origin.trim().replace(/\/+$/, "");

    if (allowedOriginsSet.has(normalized)) return true;
    if (LOCAL_DEV_ORIGIN_PATTERN.test(normalized)) return true;
    if (VERCEL_PREVIEW_PATTERNS.some((pattern) => pattern.test(normalized))) {
        return true;
    }

    return false;
};

const corsOptions = {
    origin: (origin, callback) => {
        if (isOriginAllowed(origin)) {
            return callback(null, true);
        }
        return callback(null, false);
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
    optionsSuccessStatus: 204,
    maxAge: 86400, // Cache preflight responses for 24 hours
};

const corsMiddleware = (req, res, next) => {
    // Ensure caches/CDNs vary on Origin so responses aren't served to wrong origins.
    res.vary("Origin");
    return cors(corsOptions)(req, res, next);
};

// Explicit preflight handler for disallowed origins so they get a clean 403
// instead of falling through to DB middleware or 404.
const rejectDisallowedPreflight = (req, res, next) => {
    if (req.method === "OPTIONS" && req.headers.origin && !isOriginAllowed(req.headers.origin)) {
        return res.status(403).json({
            success: false,
            message: "Origin not allowed by CORS",
        });
    }
    return next();
};

const socketCorsOptions = {
    origin: (origin, callback) => {
        if (isOriginAllowed(origin)) {
            return callback(null, true);
        }
        return callback(new Error("Origin not allowed by CORS"), false);
    },
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
};

module.exports = {
    isOriginAllowed,
    corsOptions,
    corsMiddleware,
    rejectDisallowedPreflight,
    socketCorsOptions,
    allowedOriginsSet,
};
