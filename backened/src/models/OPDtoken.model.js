
const mongoose = require("mongoose");

const opdTokenSchema = new mongoose.Schema(
    {
        patientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Patient",
            required: true,
        },

        hospitalName: {
            type: String,
            required: true,
            trim: true,
        },

        doctorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Doctor",
            required: true,
        },

        department: {
            type: String,
            required: true,
            trim: true,
        },

        tokenNumber: {
            type: Number,
            required: true,
        },

        appointmentDate: {
            type: String,
            required: true,
        },

        estimatedTime: {
            type: String,
            required: true,
        },

        // Appointment and consultation status
        status: {
            type: String,
            enum: [
                "booked",
                "accepted",
                "rejected",
                "waiting",
                "called",
                "in-consultation",
                "completed",
                "cancelled",
                "no-show",
            ],
            default: "booked",
        },

        // Chat or video consultation preference
        consultationMode: {
            type: String,
            enum: ["chat", "video", "both"],
            default: "both",
        },

        acceptedAt: Date,
        rejectedAt: Date,

        consultationStartedAt: Date,
        consultationCompletedAt: Date,

        symptoms: {
            type: String,
            trim: true,
            default: "",
        },

        notes: {
            type: String,
            trim: true,
            default: "",
        },

        checkedInAt: Date,

        queuePosition: {
            type: Number,
            default: null,
        },

        // Live consultation chat (only usable once the doctor accepts).
        // Messages are persisted so either side can reload the conversation.
        messages: [
            {
                senderId: {
                    type: mongoose.Schema.Types.ObjectId,
                    required: true,
                },
                senderRole: {
                    type: String,
                    enum: ["patient", "doctor"],
                    required: true,
                },
                message: {
                    type: String,
                    required: true,
                    trim: true,
                    maxlength: 2000,
                },
                createdAt: {
                    type: Date,
                    default: Date.now,
                },
            },
        ],
    },
    { timestamps: true }
);

// Query paths used by booking, queue and doctor/patient dashboards.
opdTokenSchema.index({ patientId: 1, appointmentDate: -1 });
opdTokenSchema.index({ doctorId: 1, appointmentDate: -1 });
opdTokenSchema.index({ status: 1, appointmentDate: 1 });
opdTokenSchema.index({
    doctorId: 1,
    hospitalName: 1,
    department: 1,
    appointmentDate: 1,
    tokenNumber: -1,
});

module.exports = mongoose.model("OPDToken", opdTokenSchema);
