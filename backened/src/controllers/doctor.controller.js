const Doctor = require('../models/doctor.model');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cloudinary = require("../config/cloudinary");

// ------------------------------------------------------------------
// Doctors directory read cache.
// The public listing is read on every page load, so we keep a very short
// in-memory cache (15s) and only return the fields the UI actually uses.
// This makes repeat page loads ~instant while staying fresh enough.
// ------------------------------------------------------------------
const DOCTORS_CACHE_TTL_MS = 15 * 1000;
const DOCTORS_CACHE_MAX_ENTRIES = 100;
const doctorsCache = new Map();

// Bounded cache: prevents unbounded memory growth from arbitrary filter
// combinations. Oldest inserted key is evicted first.
const cacheDoctors = (key, value) => {
    if (doctorsCache.size >= DOCTORS_CACHE_MAX_ENTRIES && !doctorsCache.has(key)) {
        const oldestKey = doctorsCache.keys().next().value;
        if (oldestKey !== undefined) doctorsCache.delete(oldestKey);
    }
    doctorsCache.set(key, value);
};

// Fields the frontend needs (SpecialistGrid / profile modals). Excluding
// unused fields keeps the JSON payload small and the query fast.
const DOCTOR_LIST_FIELDS = [
    "name",
    "specialization",
    "qualifications",
    "consultationFee",
    "profilePicture",
    "isOnline",
    "experienceYears",
    "medicalCouncilRegistration",
    "ratingAverage",
    "totalReviews",
].join(" ");

const invalidateDoctorsCache = () => doctorsCache.clear();

/**
 * Helper function to generate a secure JSON Web Token
 * @param {string} id - The MongoDB Doctor Document ID
 */
const generateToken = (id) => {
    return jwt.sign(
        { id },
        process.env.JWT_SECRET || 'your_fallback_secret_key_32_chars_long',
        { expiresIn: process.env.JWT_EXPIRES_IN || '30d' }
    );
};

// Brute-force protection for doctor login.
const MAX_FAILED_LOGINS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
// Compared against when the account does not exist, so response time does
// not reveal whether an email is registered.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("invalid-password-placeholder", 10);

// ==========================================
// 1. AUTHENTICATION CONTROLLERS
// ==========================================

/**
 * @desc    Register a new doctor profile into the platform
 * @route   POST /api/v1/doctors/signup
 * @access  Public
 */
exports.signup = async (req, res) => {
    try {
        const {
            name,
            email,
            phone,
            number,
            password,
            specialization,
            experienceYears,
            qualifications,
            medicalCouncilRegistration,
            consultationFee,
            consultationModes
        } = req.body;

        // 1. Enforce strict unique checks manually for better error messaging
        const existingDoctor = await Doctor.findOne({ $or: [{ email }, { phone }] });
        if (existingDoctor) {
            return res.status(400).json({
                status: 'fail',
                message: 'A doctor with this email or phone number is already registered.'
            });
        }

        // 2. Encrypt/Hash password safely
        const hashedPassword = await bcrypt.hash(
            password,
            10
        );        // 3. Create active database document
        const newDoctor = await Doctor.create({
            name,
            email,
            phone,
            number,
            password: hashedPassword,
            specialization,
            experienceYears,
            qualifications,
            medicalCouncilRegistration,
            consultationFee,
            consultationModes
        });
        invalidateDoctorsCache();

        // 4. Generate system access token 
        const token = generateToken(newDoctor._id);

        // Hide password string explicitly from returning back to client

        return res.status(201).json({
            status: 'success',
            token,
            data: { doctor: newDoctor }
        });

    } catch (err) {
        if (err?.code === 11000) {
            return res.status(400).json({
                status: 'fail',
                message: 'A doctor with this email, phone number or registration number is already registered.'
            });
        }
        return res.status(500).json({
            status: 'error',
            message: 'Registration failed.',
            error: err.message
        });
    }
};

/**
 * @desc    Authenticate registered doctor & return session token
 * @route   POST /api/v1/doctors/login
 * @access  Public
 */
/**
 * @desc    Authenticate registered doctor & return session token
 * @route   POST /api/v1/doctors/login
 * @access  Public
 */
exports.login = async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                status: 'fail',
                message: 'Please provide both email and password.'
            });
        }

        const normalizedEmail = String(email).trim().toLowerCase();
        const doctor = await Doctor.findOne({ email: normalizedEmail })
            .select('+password +failedLoginAttempts +lockUntil');

        if (!doctor) {
            // Equalise timing with the "account exists" path.
            await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => {});
            return res.status(401).json({
                status: 'fail',
                message: 'Invalid email or password.'
            });
        }

        // Locked out after too many failed attempts?
        if (doctor.lockUntil && doctor.lockUntil.getTime() > Date.now()) {
            const retryAfter = Math.ceil((doctor.lockUntil.getTime() - Date.now()) / 1000);
            res.set('Retry-After', String(retryAfter));
            return res.status(429).json({
                status: 'fail',
                message: 'Too many failed login attempts. Please try again later.',
                retryAfterSeconds: retryAfter
            });
        }

        if (!doctor.password) {
            await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => {});
            return res.status(401).json({
                status: 'fail',
                message: 'Invalid email or password.'
            });
        }

        // 3. Validate password match
        const isMatch = await bcrypt.compare(password, doctor.password);
        if (!isMatch) {
            const attempts = (doctor.failedLoginAttempts || 0) + 1;
            const update = { failedLoginAttempts: attempts };

            if (attempts >= MAX_FAILED_LOGINS) {
                update.lockUntil = new Date(Date.now() + LOGIN_LOCK_MS);
                update.failedLoginAttempts = 0;
            }

            await Doctor.updateOne({ _id: doctor._id }, { $set: update }).catch(() => {});

            return res.status(401).json({
                status: 'fail',
                message: 'Invalid email or password.'
            });
        }

        // Successful login clears any previous failures.
        if (doctor.failedLoginAttempts || doctor.lockUntil) {
            await Doctor.updateOne(
                { _id: doctor._id },
                { $set: { failedLoginAttempts: 0, lockUntil: null } }
            ).catch(() => {});
        }

        // 4. Check if profile is active in the system
        if (!doctor.isActive) {
            return res.status(403).json({
                status: 'fail',
                message: 'Your account has been deactivated. Please contact support.'
            });
        }

        // 5. Build dynamic session Token
        const token = generateToken(doctor._id);
        doctor.password = undefined; // Sanitize model instance
        doctor.failedLoginAttempts = undefined;
        doctor.lockUntil = undefined;

        return res.status(200).json({
            status: 'success',
            token,
            data: { doctor }
        });

    } catch (err) {
        return res.status(500).json({
            status: 'error',
            message: 'Login runtime failure.',
            error: err.message
        });
    }
};


// ==========================================
// 2. PROFILE & STATUS MANAGEMENT (DOCTOR ONLY)
// ==========================================

/**
 * @desc    Toggle instant video/audio consultation online switch
 * @route   PATCH /api/v1/doctors/toggle-online-status
 * @access  Private (Doctor Only)
 */
exports.toggleOnlineStatus = async (req, res) => {
    try {
        // req.user logic is populated upstream from an Authentication Middleware
        const doctor = await Doctor.findById(req.user.id);
        if (!doctor) {
            return res.status(404).json({ status: 'fail', message: 'Doctor profile not found.' });
        }

        // Flip true/false value
        doctor.isOnline = !doctor.isOnline;
        await doctor.save({ validateBeforeSave: false }); // Bypass re-validating missing password on update
        invalidateDoctorsCache();

        return res.status(200).json({
            status: 'success',
            message: `Status updated successfully. You are now ${doctor.isOnline ? 'ONLINE' : 'OFFLINE'}.`,
            isOnline: doctor.isOnline
        });

    } catch (err) {
        return res.status(500).json({
            status: 'error',
            message: 'Could not toggle presence status.',
            error: err.message
        });
    }
};

/**
 * @desc    Update profile info (Fees, Available slots, Profile pictures)
 * @route   PATCH /api/v1/doctors/update-profile
 * @access  Private (Doctor Only)
 */
exports.updateProfile = async (req, res) => {
    try {
        const allowedFields = [
            'name',
            'phone',
            'specialization',
            'experienceYears',
            'qualifications',
            'consultationFee',
            'consultationModes',
            'availability',
            'profilePicture',
            'isOnline',
        ];
        const updates = Object.fromEntries(
            allowedFields
                .filter((field) => req.body[field] !== undefined)
                .map((field) => [field, req.body[field]])
        );

        const updatedDoctor = await Doctor.findByIdAndUpdate(
            req.user.id,
            { $set: updates },
            { new: true, runValidators: true }
        ).lean();

        if (!updatedDoctor) {
            return res.status(404).json({ status: 'fail', message: 'Doctor not found.' });
        }
        invalidateDoctorsCache();

        return res.status(200).json({
            status: 'success',
            data: { doctor: updatedDoctor }
        });

    } catch (err) {
        return res.status(500).json({
            status: 'error',
            message: 'Could not execute profile modifications.',
            error: err.message
        });
    }
};

// ==========================================
// 3. TELEHEALTH SEARCH ENGINE (PATIENT/PUBLIC VIEW)
// ==========================================

/**
 * @desc    Get listings with highly efficient query strings (Filters by Spec, Fee, Online Presence)
 * @route   GET /api/v1/doctors
 * @access  Public
 */
exports.getDoctorsList = async (req, res) => {
    try {
        // Core baseline rule: only active doctors. `$ne: false` also
        // matches legacy documents that predate the isActive field.
        const queryFilter = {
            isActive: { $ne: false }
        };

        // 1. Match specific medical categories if asked
        if (req.query.specialization) {
            queryFilter.specialization = req.query.specialization;
        }

        // 2. Query for real-time immediate consultation availability
        if (req.query.isOnline === 'true') {
            queryFilter.isOnline = true;
        }

        // 3. Filter doctors under a budget constraint
        if (req.query.maxFee) {
            const maxFee = Number(req.query.maxFee);
            if (Number.isFinite(maxFee)) {
                queryFilter.consultationFee = { $lte: maxFee };
            }
        }

        // 4. Cap the payload. The homepage only renders a handful of cards,
        //    so it can pass ?limit=8 to avoid transferring the whole directory.
        const parsedLimit = Number.parseInt(req.query.limit, 10);
        const limit = Number.isFinite(parsedLimit)
            ? Math.min(Math.max(parsedLimit, 1), 100)
            : 60;
        const parsedPage = Number.parseInt(req.query.page, 10);
        const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
        const skip = (page - 1) * limit;

        const cacheKey = JSON.stringify({ queryFilter, limit, page });
        const cached = doctorsCache.get(cacheKey);

        if (cached && cached.expiresAt > Date.now()) {
            res.set('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
            res.set('X-Cache', 'HIT');
            return res.status(200).json({
                status: 'success',
                results: cached.doctors.length,
                data: { doctors: cached.doctors }
            });
        }

        // .lean() skips Mongoose document hydration (much faster) and
        // .select() keeps the response small.
        const doctors = await Doctor.find(queryFilter)
            .select(DOCTOR_LIST_FIELDS)
            .sort('-ratingAverage')
            .skip(skip)
            .limit(limit)
            .lean();

        cacheDoctors(cacheKey, {
            doctors,
            expiresAt: Date.now() + DOCTORS_CACHE_TTL_MS
        });

        res.set('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
        res.set('X-Cache', 'MISS');

        return res.status(200).json({
            status: 'success',
            results: doctors.length,
            data: { doctors }
        });

    } catch (err) {
        return res.status(500).json({
            status: 'error',
            message: 'Failed to retrieve directory listings.',
            error: err.message
        });
    }
};
exports.getDoctorProfile = async (req, res) => {
    try {
        const doctor = await Doctor.findById(req.user.id).lean();

        if (!doctor) {
            return res.status(404).json({
                status: "fail",
                message: "Doctor profile not found"
            });
        }

        return res.status(200).json({
            status: "success",
            data: {
                doctor
            }
        });

    } catch (err) {
        return res.status(500).json({
            status: "error",
            message: "Failed to get doctor profile",
            error: err.message
        });
    }
};

exports.uploadProfilePicture = async (req, res) => {
    try {
        const doctorId =
            req.doctor?._id ||
            req.user?._id ||
            req.user?.id;

        if (!doctorId) {
            return res.status(401).json({
                success: false,
                message: "Doctor authentication required",
            });
        }

        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please select an image",
            });
        }

        const result = await new Promise(
            (resolve, reject) => {
                const stream =
                    cloudinary.uploader.upload_stream(
                        {
                            folder: "abhimanyu/doctors",
                            resource_type: "image",
                        },
                        (error, result) => {
                            if (error) {
                                reject(error);
                            } else {
                                resolve(result);
                            }
                        }
                    );

                stream.end(req.file.buffer);
            }
        );

        console.log(
            "CLOUDINARY URL:",
            result.secure_url
        );

        const doctor =
            await Doctor.findByIdAndUpdate(
                doctorId,
                {
                    profilePicture:
                        result.secure_url,
                },
                {
                    new: true,
                    runValidators: true,
                }
            ).select("-password");

        if (!doctor) {
            return res.status(404).json({
                success: false,
                message: "Doctor not found",
            });
        }
        invalidateDoctorsCache();

        return res.status(200).json({
            success: true,
            message:
                "Profile picture uploaded successfully",

            data: {
                doctor,
            },

            doctor,

            profilePicture:
                result.secure_url,
        });

    } catch (error) {
        console.error(
            "CLOUDINARY UPLOAD ERROR:",
            error
        );

        return res.status(500).json({
            success: false,
            message:
                "Failed to upload profile picture",
            error: error.message,
        });
    }
};

