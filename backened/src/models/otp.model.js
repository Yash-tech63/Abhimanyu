const mongoose = require("mongoose");

// OTP records live in MongoDB (not an in-memory Map) so that sending and
// verifying can happen on different server instances / serverless functions.
// This is required for horizontal scaling.
const otpSchema = new mongoose.Schema(
    {
        email: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true,
        },

        // Only a hash is stored — never the plain 6-digit OTP.
        otpHash: {
            type: String,
            required: true,
        },

        // Failed verification attempts for this OTP.
        attempts: {
            type: Number,
            default: 0,
        },

        // Resend throttling (per email).
        sendCount: {
            type: Number,
            default: 1,
        },
        windowStartedAt: {
            type: Date,
            default: Date.now,
        },
        lastSentAt: {
            type: Date,
            default: Date.now,
        },

        expiresAt: {
            type: Date,
            required: true,
        },
    },
    { timestamps: true }
);

// MongoDB automatically deletes expired OTP documents (checked ~every 60s).
// The controller also checks expiresAt so verification is correct even
// before the TTL monitor runs.
otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("Otp", otpSchema);
