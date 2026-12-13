const mongoose = require("mongoose");

/**
 * One live call per OPD appointment.
 *
 * Socket.IO cannot run on serverless hosts (e.g. Vercel), so the client can
 * fall back to HTTP polling. This document is the shared state used by that
 * fallback: the caller writes the offer, the callee writes the answer, and
 * both sides exchange ICE candidates by polling.
 */
const callSessionSchema = new mongoose.Schema(
    {
        tokenId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "OPDToken",
            required: true,
            unique: true,
        },

        patientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Patient",
            required: true,
        },

        doctorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Doctor",
            required: true,
        },

        callerId: {
            type: mongoose.Schema.Types.ObjectId,
            required: true,
        },

        callerRole: {
            type: String,
            enum: ["patient", "doctor"],
            required: true,
        },

        callerName: {
            type: String,
            default: "",
        },

        status: {
            type: String,
            enum: ["ringing", "answered", "declined", "ended"],
            default: "ringing",
        },

        offer: { type: mongoose.Schema.Types.Mixed, default: null },
        answer: { type: mongoose.Schema.Types.Mixed, default: null },

        candidates: [
            {
                role: { type: String, enum: ["patient", "doctor"] },
                candidate: { type: mongoose.Schema.Types.Mixed },
                createdAt: { type: Date, default: Date.now },
            },
        ],

        tokenNumber: Number,
        department: String,
    },
    { timestamps: true }
);

// Abandoned calls are cleaned up automatically after an hour.
callSessionSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 3600 });

module.exports =
    mongoose.models.CallSession ||
    mongoose.model("CallSession", callSessionSchema);
