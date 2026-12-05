const crypto = require("crypto");
const Otp = require("../models/otp.model");
const sendOTPEmail = require("../../utils/sendEmail");

// ------------------------------------------------------------------
// OTP policy
// ------------------------------------------------------------------
const OTP_TTL_MS = 5 * 60 * 1000;          // valid for 5 minutes
const RESEND_COOLDOWN_MS = 60 * 1000;      // 1 resend per minute per email
const SEND_WINDOW_MS = 60 * 60 * 1000;     // hourly send window
const MAX_SENDS_PER_WINDOW = 5;            // max OTP emails per hour
const MAX_VERIFY_ATTEMPTS = 5;             // wrong guesses before invalidation

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_REGEX = /^\d{6}$/;

const getOtpSecret = () =>
    process.env.OTP_SECRET || process.env.JWT_SECRET || "dev-only-otp-secret";

/** HMAC keeps OTPs unreadable if the database leaks. */
const hashOtp = (email, otp) =>
    crypto
        .createHmac("sha256", getOtpSecret())
        .update(`${email}:${otp}`)
        .digest("hex");

/** Constant-time comparison to avoid timing leaks. */
const hashesMatch = (a, b) => {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const bufA = Buffer.from(a, "hex");
    const bufB = Buffer.from(b, "hex");
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
};

const normalizeEmail = (email) =>
    typeof email === "string" ? email.trim().toLowerCase() : "";

// ------------------------------------------------------------------
// SEND OTP
// ------------------------------------------------------------------
const sendOTP = async (req, res) => {
    try {
        const email = normalizeEmail(req.body?.email);

        if (!email || !EMAIL_REGEX.test(email) || email.length > 254) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid email",
            });
        }

        const now = Date.now();
        const existing = await Otp.findOne({ email }).lean();

        // Resend cooldown (also protects against email bombing).
        if (existing?.lastSentAt && now - new Date(existing.lastSentAt).getTime() < RESEND_COOLDOWN_MS) {
            const retryAfter = Math.ceil(
                (RESEND_COOLDOWN_MS - (now - new Date(existing.lastSentAt).getTime())) / 1000
            );
            res.set("Retry-After", String(retryAfter));
            return res.status(429).json({
                success: false,
                message: `Please wait ${retryAfter} seconds before requesting a new OTP.`,
                retryAfterSeconds: retryAfter,
            });
        }

        // Hourly send window.
        const windowExpired =
            !existing?.windowStartedAt ||
            now - new Date(existing.windowStartedAt).getTime() > SEND_WINDOW_MS;

        const sendCount = windowExpired ? 1 : (existing.sendCount || 0) + 1;

        if (sendCount > MAX_SENDS_PER_WINDOW) {
            return res.status(429).json({
                success: false,
                message: "Too many OTP requests for this email. Please try again later.",
            });
        }

        const otp = crypto.randomInt(100000, 1000000).toString();
        const expiresAt = new Date(now + OTP_TTL_MS);

        await Otp.findOneAndUpdate(
            { email },
            {
                $set: {
                    otpHash: hashOtp(email, otp),
                    attempts: 0,
                    sendCount,
                    windowStartedAt: windowExpired
                        ? new Date(now)
                        : existing.windowStartedAt,
                    lastSentAt: new Date(now),
                    expiresAt,
                },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        try {
            await sendOTPEmail(email, otp);
        } catch (error) {
            // Never keep an OTP the user did not receive.
            await Otp.deleteOne({ email }).catch(() => {});
            throw error;
        }

        return res.status(200).json({
            success: true,
            message: "OTP sent successfully to your email",
        });
    } catch (error) {
        console.error("Send OTP Error:", error.message);
        return res.status(500).json({
            success: false,
            message: "Failed to send OTP",
        });
    }
};

// ------------------------------------------------------------------
// VERIFY OTP
// ------------------------------------------------------------------
const verifyOTP = async (req, res) => {
    try {
        const email = normalizeEmail(req.body?.email);
        const otp = typeof req.body?.otp === "string" ? req.body.otp.trim() : "";

        if (!email || !EMAIL_REGEX.test(email) || !OTP_REGEX.test(otp)) {
            return res.status(400).json({
                success: false,
                message: "Email and a valid 6-digit OTP are required",
            });
        }

        const record = await Otp.findOne({ email });

        if (!record) {
            return res.status(400).json({
                success: false,
                message: "OTP not found or already used. Please request a new OTP.",
            });
        }

        if (Date.now() > new Date(record.expiresAt).getTime()) {
            await Otp.deleteOne({ _id: record._id }).catch(() => {});
            return res.status(400).json({
                success: false,
                message: "OTP expired. Please request a new OTP.",
            });
        }

        if (record.attempts >= MAX_VERIFY_ATTEMPTS) {
            await Otp.deleteOne({ _id: record._id }).catch(() => {});
            return res.status(429).json({
                success: false,
                message: "Too many incorrect attempts. Please request a new OTP.",
            });
        }

        if (!hashesMatch(record.otpHash, hashOtp(email, otp))) {
            // Count the miss atomically.
            const updated = await Otp.findOneAndUpdate(
                { _id: record._id },
                { $inc: { attempts: 1 } },
                { new: true, projection: { attempts: 1 } }
            ).lean();

            if ((updated?.attempts || 0) >= MAX_VERIFY_ATTEMPTS) {
                await Otp.deleteOne({ _id: record._id }).catch(() => {});
                return res.status(429).json({
                    success: false,
                    message: "Too many incorrect attempts. Please request a new OTP.",
                });
            }

            return res.status(400).json({
                success: false,
                message: "Invalid OTP",
                attemptsRemaining: Math.max(
                    MAX_VERIFY_ATTEMPTS - (updated?.attempts || 0),
                    0
                ),
            });
        }

        // Single-use: delete on success.
        await Otp.deleteOne({ _id: record._id }).catch(() => {});

        return res.status(200).json({
            success: true,
            message: "OTP verified successfully",
            user: { email },
        });
    } catch (error) {
        console.error("Verify OTP Error:", error.message);
        return res.status(500).json({
            success: false,
            message: "OTP verification failed",
        });
    }
};

module.exports = {
    sendOTP,
    verifyOTP,
};
