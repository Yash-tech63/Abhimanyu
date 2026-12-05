const express = require("express");

const router =
    express.Router();

const {
    registerPatient,
    loginPatient,
    getPatientProfile,
    updatePatientProfile,
    googleLogin
} = require(
    "../controllers/auth.controller"
);

const {
    verifyToken
} = require(
    "../middleware/auth.middleware"
);

const {
    loginLimiter,
    registerLimiter,
    googleLoginLimiter,
} = require(
    "../middleware/rateLimit"
);

// REGISTER
router.post(
    "/register",
    registerLimiter,
    registerPatient
);

// LOGIN
router.post(
    "/login",
    loginLimiter,
    loginPatient
);

// PROTECTED PROFILE
router.get(
    "/profile",
    verifyToken,
    getPatientProfile
);

router.put(
    "/profile",
    verifyToken,
    updatePatientProfile
);

router.post(
    "/google",
    googleLoginLimiter,
    googleLogin
);

module.exports =
    router;
