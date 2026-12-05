const mongoose = require("mongoose");
const OPDToken = require("../models/OPDtoken.model");
const sendOPDEmail = require("../../utils/sendOPDEmail");
const patientModel = require("../models/Patient.model");

// Atomic per-(hospital, doctor, department, date) sequence counter so
// concurrent bookings can never receive the same tokenNumber.
const opdCounterSchema = new mongoose.Schema(
    {
        _id: { type: String, required: true },
        seq: { type: Number, default: 0 },
    },
    { versionKey: false }
);
const OPDCounter =
    mongoose.models.OPDCounter || mongoose.model("OPDCounter", opdCounterSchema);

const getNextTokenNumber = async ({
    hospitalName,
    doctorId,
    department,
    appointmentDate,
}) => {
    const counterId = `opd:${hospitalName}:${doctorId}:${department}:${appointmentDate}`;
    const existingCounter = await OPDCounter.findById(counterId).lean();
    if (!existingCounter) {
        // Seed from existing max token if tokens already exist before counter was introduced.
        const lastToken = await OPDToken.findOne({
            hospitalName,
            doctorId,
            department,
            appointmentDate,
        })
            .sort({ tokenNumber: -1 })
            .select("tokenNumber")
            .lean();
        const seed = lastToken?.tokenNumber || 0;
        await OPDCounter.updateOne(
            { _id: counterId },
            { $setOnInsert: { seq: seed } },
            { upsert: true }
        );
    }

    const updated = await OPDCounter.findOneAndUpdate(
        { _id: counterId },
        { $inc: { seq: 1 } },
        { upsert: true, returnDocument: "after" }
    ).lean();

    return updated.seq;
};

// Bounded pagination so a single request can never load the whole
// collection into memory. Callers can override with ?limit=&page=.
const getPagination = (req, defaultLimit = 200, maxLimit = 500) => {
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(parsedLimit)
        ? Math.min(Math.max(parsedLimit, 1), maxLimit)
        : defaultLimit;
    const parsedPage = Number.parseInt(req.query.page, 10);
    const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
    return { limit, skip: (page - 1) * limit, page };
};
// ==========================================
// CREATE OPD TOKEN
// ==========================================
const createOPDToken = async (req, res) => {
    try {
        const {
            patientId,
            hospitalName,
            doctorId,
            department,
            appointmentDate,
            estimatedTime,
            symptoms,
        } = req.body;

        // Required fields
        if (
            !patientId ||
            !hospitalName ||
            !doctorId ||
            !department ||
            !appointmentDate ||
            !estimatedTime
        ) {
            return res.status(400).json({
                success: false,
                message: "All required fields are required",
            });
        }

        // A patient may only book for their own account.
        if (!req.user?.id || String(req.user.id) !== String(patientId)) {
            return res.status(403).json({
                success: false,
                message: "You can only create appointments for your own account",
            });
        }

        // Find patient
        const patient = await patientModel.findById(patientId);

        if (!patient) {
            return res.status(404).json({
                success: false,
                message: "Patient not found",
            });
        }

        // Check existing active token
        const existingToken = await OPDToken.findOne({
            patientId,
            doctorId,
            appointmentDate,
            status: {
                $nin: ["cancelled", "completed", "no-show"],
            },
        });

        if (existingToken) {
            return res.status(400).json({
                success: false,
                message: "You already have an active token for this doctor",
                token: existingToken,
            });
        }

        // Atomic token number allocation (prevents race conditions under concurrent bookings)
        const tokenNumber = await getNextTokenNumber({
            hospitalName,
            doctorId,
            department,
            appointmentDate,
        });

        // Calculate queue position
        const queuePosition =
            await OPDToken.countDocuments({
                hospitalName,
                doctorId,
                department,
                appointmentDate,
                status: {
                    $in: ["booked", "waiting", "called"],
                },
            }) + 1;

        // Create OPD token
        const token = await OPDToken.create({
            patientId,
            hospitalName,
            doctorId,
            department,
            tokenNumber,
            appointmentDate,
            estimatedTime,
            symptoms,
            queuePosition,
            status: "booked",
        });
        // Update patient profile with appointment
        await patientModel.findByIdAndUpdate(
            patientId,
            {
                $push: {
                    appointments: {
                        tokenId: token._id,
                        doctorId,
                        appointmentDate,
                        department,
                        tokenNumber,
                        estimatedTime,
                        status: "booked",
                    },
                },
            },
            { new: true }
        );

        // Email is best-effort and must not delay/fail the booking.
        sendOPDEmail({
            email: patient.email,
            name: patient.name,
            tokenNumber,
            department,
            appointmentDate,
            estimatedTime,
            queuePosition,
            status: token.status,
        }).catch((error) =>
            console.error("OPD email failed:", error.message)
        );

        // Success response
        return res.status(201).json({
            success: true,
            message: "OPD token generated successfully",
            token,
        });

    } catch (error) {

        console.error("Create OPD Token Error:", error);
        console.error("ERROR MESSAGE:", error.message);

        return res.status(500).json({
            success: false,
            message: "Failed to generate OPD token",
            error: error.message,
        });
    }
};


// ==========================================
// GET PATIENT TOKENS
// ==========================================
const getPatientTokens = async (req, res) => {
    try {
        const { patientId } = req.params;
        const { limit, skip } = getPagination(req);

        if (!req.user?.id || String(req.user.id) !== String(patientId)) {
            return res.status(403).json({
                success: false,
                message: "You can only view your own appointments",
            });
        }

        const tokens = await OPDToken.find({
            patientId,
        })
            .select("-messages")
            .populate("doctorId", "name specialization")
            .sort({ appointmentDate: -1 })
            .skip(skip)
            .limit(limit)
            .lean();

        res.set("Cache-Control", "private, no-store");
        return res.status(200).json({
            success: true,
            count: tokens.length,
            tokens,
        });
    } catch (error) {
        console.error("Get Patient Tokens Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch patient tokens",
            error: error.message,
        });
    }
};


// ==========================================
// GET TODAY'S QUEUE
// ==========================================
const getTodayQueue = async (req, res) => {
    try {
        const {
            hospitalName,
            doctorId,
            department,
        } = req.query;

        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        const filter = {
            appointmentDate: {
                $gte: startOfDay,
                $lte: endOfDay,
            },

            status: {
                $in: [
                    "booked",
                    "waiting",
                    "called",
                    "in-consultation",
                ],
            },
        };

        if (hospitalName) {
            filter.hospitalName = hospitalName;
        }

        if (doctorId) {
            filter.doctorId = doctorId;
        }

        if (department) {
            filter.department = department;
        }

        // Doctors may only read their own queue.
        if (doctorId && String(doctorId) !== String(req.user.id)) {
            return res.status(403).json({
                success: false,
                message: "You can only view your own queue",
            });
        }
        filter.doctorId = req.user.id;

        const { limit, skip } = getPagination(req);

        const queue = await OPDToken.find(filter)
            .populate("patientId", "name email phone")
            .populate("doctorId", "name specialization")
            .sort({ tokenNumber: 1 })
            .skip(skip)
            .limit(limit)
            .lean();

        return res.status(200).json({
            success: true,
            count: queue.length,
            queue,
        });
    } catch (error) {
        console.error("Get Queue Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch queue",
            error: error.message,
        });
    }
};


// ==========================================
// GET SINGLE TOKEN
// ==========================================
const getOPDToken = async (req, res) => {
    try {
        const { tokenId } = req.params;

        const token = await OPDToken.findById(tokenId)
            .populate("patientId", "name email phone")
            .populate("hospitalName", "name address")
            .populate("doctorId", "name specialization");

        if (!token) {
            return res.status(404).json({
                success: false,
                message: "OPD token not found",
            });
        }

        return res.status(200).json({
            success: true,
            token,
        });
    } catch (error) {
        console.error("Get Token Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch token",
            error: error.message,
        });
    }
};


// ==========================================
// UPDATE TOKEN STATUS
// ==========================================
const updateTokenStatus = async (req, res) => {
    try {
        const { tokenId } = req.params;
        const { status } = req.body;

        const allowedStatus = [
            "booked",
            "waiting",
            "called",
            "in-consultation",
            "completed",
            "cancelled",
            "no-show",
        ];

        if (!allowedStatus.includes(status)) {
            return res.status(400).json({
                success: false,
                message: "Invalid token status",
            });
        }

        const token = await OPDToken.findByIdAndUpdate(
            tokenId,
            { status },
            {
                new: true,
                runValidators: true,
            }
        );

        if (!token) {
            return res.status(404).json({
                success: false,
                message: "OPD token not found",
            });
        }

        return res.status(200).json({
            success: true,
            message: "Token status updated successfully",
            token,
        });
    } catch (error) {
        console.error("Update Status Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to update token status",
            error: error.message,
        });
    }
};


// ==========================================
// CANCEL TOKEN
// ==========================================
const cancelOPDToken = async (req, res) => {
    try {
        const { tokenId } = req.params;

        const token = await OPDToken.findByIdAndUpdate(
            tokenId,
            {
                status: "cancelled",
            },
            {
                new: true,
            }
        );

        if (!token) {
            return res.status(404).json({
                success: false,
                message: "OPD token not found",
            });
        }

        return res.status(200).json({
            success: true,
            message: "OPD token cancelled successfully",
            token,
        });
    } catch (error) {
        console.error("Cancel Token Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to cancel token",
            error: error.message,
        });
    }
};
const getDoctorTokens = async (req, res) => {
    try {
        const { doctorId } = req.params;

        if (!doctorId) {
            return res.status(400).json({
                success: false,
                message: "Doctor ID is required",
            });
        }

        if (!req.user?.id || String(req.user.id) !== String(doctorId)) {
            return res.status(403).json({
                success: false,
                message: "You can only view your own appointments",
            });
        }

        const { limit, skip } = getPagination(req);

        const tokens = await OPDToken.find({
            doctorId: doctorId,
            status: {
                $nin: ["cancelled"],
            },
        })
            .select("-messages")
            .populate("patientId", "name email phone")
            .populate(
                "doctorId",
                "name email specialization profilePicture"
            )
            .sort({
                appointmentDate: -1,
                tokenNumber: 1,
            })
            .skip(skip)
            .limit(limit)
            .lean();

        return res.status(200).json({
            success: true,
            count: tokens.length,
            tokens,
        });

    } catch (error) {
        console.error("GET DOCTOR TOKENS ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch doctor tokens",
            error: error.message,
        });
    }
};


// GET LIVE CONSULTATION CHAT HISTORY (participant only, via middleware)
const getTokenMessages = async (req, res) => {
    try {
        const activeStatuses = ["accepted", "waiting", "called", "in-consultation"];
        return res.status(200).json({
            success: true,
            tokenId: req.opdToken._id,
            status: req.opdToken.status,
            isActive: activeStatuses.includes(req.opdToken.status),
            messages: req.opdToken.messages || [],
        });
    } catch (error) {
        console.error("Get token messages error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to fetch consultation messages",
        });
    }
};

// DOCTOR ACCEPTS APPOINTMENT
const acceptAppointment = async (req, res) => {
    try {
        const { tokenId } = req.params;

        // req.doctor is populated by requireDoctorParticipant middleware;
        // fall back to the decoded JWT id for safety.
        const doctorId = req.doctor?._id || req.user?.id || req.user?._id;

        if (!doctorId) {
            return res.status(401).json({
                success: false,
                message: "Doctor authentication required",
            });
        }

        // Atomic status transition prevents double-accept or accept/reject race conditions.
        const token = await OPDToken.findOneAndUpdate(
            { _id: tokenId, doctorId, status: "booked" },
            { $set: { status: "accepted", acceptedAt: new Date() } },
            { new: true }
        );

        if (!token) {
            const exists = await OPDToken.findOne({ _id: tokenId, doctorId })
                .select("status")
                .lean();
            if (!exists) {
                return res.status(404).json({
                    success: false,
                    message: "Appointment not found",
                });
            }
            return res.status(400).json({
                success: false,
                message: "This appointment cannot be accepted",
            });
        }

        const populatedToken = await OPDToken.findById(token._id)
            .populate("patientId", "name email phone")
            .populate("doctorId", "name specialization");

        // Notify both users if Socket.IO is configured
        const io = req.app.get("io");

        if (io) {
            const payload = { token: populatedToken };
            // Consultation room (open in the live-consultation UI) plus each
            // participant's personal room (auto-joined on socket connect),
            // so the patient is notified even outside the consultation UI.
            io.to(`appointment_${token._id}`).emit("appointment_accepted", payload);
            io.to(`user_${token.patientId}`).emit("appointment_accepted", payload);
            io.to(`user_${token.doctorId}`).emit("appointment_accepted", payload);
            io.to(`patient_${token.patientId}`).emit("appointment_accepted", payload);
            io.to(`appointment_${token._id}`).emit("appointment_status", {
                tokenId: token._id,
                status: token.status,
                token: populatedToken,
            });
        }

        return res.status(200).json({
            success: true,
            message: "Appointment accepted successfully",
            token: populatedToken,
        });
    } catch (error) {
        console.error("Accept appointment error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to accept appointment",
        });
    }
};


// DOCTOR REJECTS APPOINTMENT
const rejectAppointment = async (req, res) => {
    try {
        const { tokenId } = req.params;
        const { reason } = req.body;

        const doctorId = req.doctor?._id || req.user?.id || req.user?._id;

        if (!doctorId) {
            return res.status(401).json({
                success: false,
                message: "Doctor authentication required",
            });
        }

        const token = await OPDToken.findOneAndUpdate(
            {
                _id: tokenId,
                doctorId,
                status: "booked",
            },
            {
                $set: {
                    status: "rejected",
                    rejectedAt: new Date(),
                    notes: reason || "",
                },
            },
            { new: true }
        );

        if (!token) {
            return res.status(404).json({
                success: false,
                message: "Pending appointment not found",
            });
        }

        const io = req.app.get("io");

        if (io) {
            const payload = {
                tokenId: token._id,
                reason: reason || "Doctor is unavailable",
            };
            io.to(`appointment_${token._id}`).emit("appointment_rejected", payload);
            io.to(`user_${token.patientId}`).emit("appointment_rejected", payload);
            io.to(`patient_${token.patientId}`).emit("appointment_rejected", payload);
            io.to(`appointment_${token._id}`).emit("appointment_status", {
                tokenId: token._id,
                status: token.status,
            });
        }

        return res.status(200).json({
            success: true,
            message: "Appointment rejected",
            token,
        });
    } catch (error) {
        console.error("Reject appointment error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to reject appointment",
        });
    }
};



module.exports = { createOPDToken, acceptAppointment, rejectAppointment, getOPDToken, getTodayQueue, getPatientTokens, updateTokenStatus, cancelOPDToken, getDoctorTokens, getTokenMessages }