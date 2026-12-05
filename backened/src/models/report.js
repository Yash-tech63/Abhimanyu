const mongoose = require("mongoose");

const reportSchema = new mongoose.Schema(
    {
        patient: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },

        originalName: {
            type: String,
            required: true,
        },

        fileName: {
            type: String,
            required: true,
        },

        fileUrl: {
            type: String,
            required: true,
        },

        fileType: {
            type: String,
        },

        fileSize: {
            type: Number,
        },
    },
    {
        timestamps: true,
    }
);

// Report list is always queried per patient, newest first.
reportSchema.index({ patient: 1, createdAt: -1 });

module.exports = mongoose.model("Report", reportSchema);