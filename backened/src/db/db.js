const mongoose = require("mongoose");

// Cache the connection promise on globalThis so concurrent callers and warm
// serverless invocations reuse a single MongoDB connection instead of opening
// a new one on every request.
const globalCache = globalThis.__abhimanyuDbCache || {
    promise: null,
};
globalThis.__abhimanyuDbCache = globalCache;

const connectDB = async () => {
    // 1 = connected: reuse the active connection immediately.
    if (mongoose.connection.readyState === 1) {
        return mongoose.connection;
    }
    if (globalCache.promise) {
        return globalCache.promise;
    }

    const mongoUri = process.env.MONGO_URI;
    if (!mongoUri) {
        throw new Error("MONGO_URI environment variable is not configured");
    }

    const isServerless = Boolean(process.env.VERCEL);
    const maxPoolSize =
        Number(process.env.MONGO_MAX_POOL_SIZE) || (isServerless ? 5 : 20);
    const minPoolSize =
        Number(process.env.MONGO_MIN_POOL_SIZE) || (isServerless ? 0 : 2);

    globalCache.promise = mongoose
        .connect(mongoUri, {
            serverSelectionTimeoutMS:
                Number(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS) || 30000,
            connectTimeoutMS: 30000,
            socketTimeoutMS: 45000,
            maxPoolSize,
            minPoolSize,
            maxIdleTimeMS: 60000,
        })
        .then((connection) => {
            console.log(`MongoDB Connected: ${connection.connection.host}`);
            return connection;
        })
        .catch((error) => {
            console.error("MongoDB Connection Error:", error.message);
            // Allow a later request to retry the connection.
            globalCache.promise = null;
            throw error;
        });

    return globalCache.promise;
};

module.exports = connectDB;
