const mongoose = require("mongoose");

// ------------------------------------------------------------------
// MongoDB-backed store for express-rate-limit.
//
// Why: the default MemoryStore lives inside one Node process. With
// multiple instances / serverless functions, an attacker gets
// (instances × limit) attempts. This store keeps counters in MongoDB,
// so the limit is shared by every instance.
//
// Only auth / OTP endpoints use this store (low traffic, high value).
// The global API limiter stays in-memory so normal traffic does not
// hit the database for every request.
// ------------------------------------------------------------------

const counterSchema = new mongoose.Schema(
    {
        _id: { type: String },
        hits: { type: Number, default: 0 },
        resetAt: { type: Date, required: true },
    },
    { versionKey: false }
);

// Auto-remove expired windows.
counterSchema.index({ resetAt: 1 }, { expireAfterSeconds: 0 });

const RateLimitCounter =
    mongoose.models.RateLimitCounter ||
    mongoose.model("RateLimitCounter", counterSchema);

class MongoRateLimitStore {
    constructor(prefix = "rl") {
        this.prefix = prefix;
        this.windowMs = 60_000;
        // Used when MongoDB is unavailable so auth endpoints keep working
        // instead of failing with a 500.
        this.memory = new Map();
    }

    init(options) {
        if (options?.windowMs) {
            this.windowMs = options.windowMs;
        }
    }

    key(key) {
        return `${this.prefix}:${key}`;
    }

    incrementMemory(id, now, nextReset) {
        const entry = this.memory.get(id);
        if (!entry || entry.resetTime <= now) {
            this.memory.set(id, { hits: 1, resetTime: nextReset });
            return { totalHits: 1, resetTime: nextReset };
        }
        entry.hits += 1;
        return { totalHits: entry.hits, resetTime: entry.resetTime };
    }

    async increment(key) {
        const id = this.key(key);
        const now = new Date();
        const nextReset = new Date(now.getTime() + this.windowMs);

        try {
            // Plain (non-pipeline) updates: aggregation-pipeline updates are
            // rejected by Mongoose 9 unless the query is explicitly flagged,
            // and this keeps the store compatible across versions.
            //
            // 1) Active window -> just increment.
            let doc = await RateLimitCounter.findOneAndUpdate(
                { _id: id, resetAt: { $gt: now } },
                { $inc: { hits: 1 } },
                { returnDocument: "after" }
            ).lean();

            // 2) No active window -> start a fresh one.
            if (!doc) {
                doc = await RateLimitCounter.findOneAndUpdate(
                    { _id: id },
                    { $set: { hits: 1, resetAt: nextReset } },
                    { upsert: true, returnDocument: "after" }
                ).lean();
            }

            return {
                totalHits: doc?.hits ?? 1,
                resetTime: doc?.resetAt ?? nextReset,
            };
        } catch (error) {
            console.error(
                "Rate limit store unavailable, using memory fallback:",
                error.message
            );
            return this.incrementMemory(id, now, nextReset);
        }
    }

    async decrement(key) {
        try {
            await RateLimitCounter.updateOne(
                { _id: this.key(key) },
                { $inc: { hits: -1 } }
            );
        } catch (error) {
            console.error("Rate limit decrement failed:", error.message);
        }
    }

    async resetKey(key) {
        try {
            await RateLimitCounter.deleteOne({ _id: this.key(key) });
        } catch (error) {
            console.error("Rate limit reset failed:", error.message);
        }
    }
}

module.exports = { MongoRateLimitStore };
