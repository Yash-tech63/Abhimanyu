const mongoose = require("mongoose");

// Cache the connection promise so concurrent callers (and Vercel warm
// invocations) reuse a single MongoDB connection instead of opening a new
// one on every request. This keeps the first API call fast.
let connectionPromise = null;

const connectDB = async () => {
    // 1 = connected, 2 = connecting: reuse what we already have.
    if (mongoose.connection.readyState === 1) {
        return mongoose.connection;
    }
    if (connectionPromise) {
        return connectionPromise;
    }

    connectionPromise = mongoose
        .connect(process.env.MONGO_URI, {
            // Atlas cold handshakes can take 10-20s on some networks.
            // Too small a value makes every connection attempt fail and
            // the API answers 503 forever. Configurable for slow links.
            serverSelectionTimeoutMS:
                Number(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS) || 30000,
            connectTimeoutMS: 30000,
            maxPoolSize: 10,
        })
        .then((connection) => {
            console.log(`MongoDB Connected: ${connection.connection.host}`);
            return connection;
        })
        .catch((error) => {
            console.error("MongoDB Connection Error:", error.message);
            // Allow a later request to retry the connection.
            connectionPromise = null;
            throw error;
        });

    return connectionPromise;
};

module.exports = connectDB;
