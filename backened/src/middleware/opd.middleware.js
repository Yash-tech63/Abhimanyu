const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const OPDToken = require("../models/OPDtoken.model");
const Doctor = require("../models/doctor.model");

// Doctor tokens are issued with this fallback when JWT_SECRET is unset
// (see doctor.controller.js); patient tokens always use JWT_SECRET.
// Accept either so a socket/REST caller from either flow can authenticate.
const getJwtSecret = () =>
    process.env.JWT_SECRET || "your_fallback_secret_key_32_chars_long";

const decodeAuth = (req) => {
    const authorization = req.headers.authorization || "";
    const [scheme, token] = authorization.split(" ");
    if (scheme !== "Bearer" || !token) return null;
    return jwt.verify(token, getJwtSecret());
};

const sendAuthError = (res, error) => {
    if (error && error.name === "TokenExpiredError") {
        return res.status(401).json({
            success: false,
            message: "Token expired. Please login again.",
        });
    }
    return res.status(401).json({
        success: false,
        message: "Invalid or expired token",
    });
};

/**
 * Verifies the Bearer JWT and loads the appointment named by
 * req.params.tokenId. Only the patient or the doctor *on that
 * appointment* may proceed; sets req.user / req.doctor / req.patient /
 * req.opdToken / req.participantRole.
 */
const requireAppointmentParticipant = async (req, res, next) => {
    try {
        const decoded = decodeAuth(req);
        if (!decoded) {
            return res.status(401).json({
                success: false,
                message: "Authentication token is required",
            });
        }

        const userId = decoded.id || decoded._id;
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Invalid token payload",
            });
        }

        const { tokenId } = req.params;
        if (!tokenId || !mongoose.isValidObjectId(tokenId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid appointment token id",
            });
        }

        const opdToken = await OPDToken.findById(tokenId);
        if (!opdToken) {
            return res.status(404).json({
                success: false,
                message: "Appointment not found",
            });
        }

        const isPatient =
            String(opdToken.patientId) === String(userId);
        const isDoctor = String(opdToken.doctorId) === String(userId);

        if (!isPatient && !isDoctor) {
            return res.status(403).json({
                success: false,
                message:
                    "You are not a participant of this appointment",
            });
        }

        req.user = { id: userId, _id: userId };
        req.participantRole = isDoctor ? "doctor" : "patient";
        req.opdToken = opdToken;
        if (isDoctor) req.doctor = { _id: opdToken.doctorId };
        if (isPatient) req.patient = { _id: opdToken.patientId };

        return next();
    } catch (error) {
        if (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError") {
            return sendAuthError(res, error);
        }
        console.error("OPD participant auth error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to verify appointment access",
        });
    }
};

/** Same as requireAppointmentParticipant, but doctor-only. */
const requireDoctorParticipant = async (req, res, next) => {
    return requireAppointmentParticipant(req, res, () => {
        if (req.participantRole !== "doctor") {
            return res.status(403).json({
                success: false,
                message: "Only the appointment doctor can do this",
            });
        }
        return next();
    });
};

/**
 * Verifies a valid, active doctor JWT. Used by doctor dashboard routes
 * that are not tied to a single appointment (queue, doctor token list).
 */
const requireDoctorAccount = async (req, res, next) => {
    try {
        const decoded = decodeAuth(req);
        if (!decoded) {
            return res.status(401).json({
                success: false,
                message: "Authentication token is required",
            });
        }

        const userId = decoded.id || decoded._id;
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Invalid token payload",
            });
        }

        const doctor = await Doctor.findById(userId)
            .select("_id isActive")
            .lean();

        if (!doctor) {
            return res.status(403).json({
                success: false,
                message: "Doctor access required",
            });
        }

        if (doctor.isActive === false) {
            return res.status(403).json({
                success: false,
                message: "Your account is deactivated. Access denied.",
            });
        }

        req.user = { id: userId, _id: userId };
        req.doctor = doctor;
        return next();
    } catch (error) {
        return sendAuthError(res, error);
    }
};

module.exports = {
    requireAppointmentParticipant,
    requireDoctorParticipant,
    requireDoctorAccount,
    getJwtSecret,
};
