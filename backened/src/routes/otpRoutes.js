const express = require('express');

const router = express.Router();

const {
    sendOTP,
    verifyOTP,
} = require('../controllers/otpController');

const {
    otpSendIpLimiter,
    otpSendEmailLimiter,
    otpVerifyIpLimiter,
    otpVerifyEmailLimiter,
} = require('../middleware/rateLimit');

// Two layers per endpoint:
//   1. per-IP  -> stops one attacker spamming many emails
//   2. per-email -> stops many IPs bombing a single inbox
router.post(
    '/send',
    otpSendIpLimiter,
    otpSendEmailLimiter,
    sendOTP
);

router.post(
    '/verify',
    otpVerifyIpLimiter,
    otpVerifyEmailLimiter,
    verifyOTP
);

module.exports = router;
