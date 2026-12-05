const express = require("express");
const router = express.Router();

const opdTokenController = require("../controllers/opdTokenController");
const {
    requireAppointmentParticipant,
    requireDoctorParticipant,
    requireDoctorAccount,
} = require("../middleware/opd.middleware");
const { verifyToken } = require("../middleware/auth.middleware");
const { writeLimiter } = require("../middleware/rateLimit");

// Existing routes
// Create: must be logged in as the patient the token is being created for.
router.post("/create", verifyToken, writeLimiter, opdTokenController.createOPDToken);

// Single token + mutations: only a participant on that appointment.
router.get("/get/:tokenId", requireAppointmentParticipant, opdTokenController.getOPDToken);

// Per-user listings: token owner only.
router.get("/patient/:patientId", verifyToken, opdTokenController.getPatientTokens);

// Doctor-only dashboard routes.
router.get("/today", requireDoctorAccount, opdTokenController.getTodayQueue);
router.get("/doctor/:doctorId", requireDoctorAccount, opdTokenController.getDoctorTokens);

router.put("/update/:tokenId", requireAppointmentParticipant, opdTokenController.updateTokenStatus);
router.delete("/delete/:tokenId", requireAppointmentParticipant, opdTokenController.cancelOPDToken);

// Live consultation chat history — only the patient/doctor on this
// appointment may read it (used to restore chat on reload/reconnect).
router.get(
    "/:tokenId/messages",
    requireAppointmentParticipant,
    opdTokenController.getTokenMessages
);

// Doctor appointment actions — doctor JWT verified AND matched against
// the appointment's doctorId by the middleware (sets req.doctor).
router.patch(
    "/:tokenId/accept",
    requireDoctorParticipant,
    opdTokenController.acceptAppointment
);

router.patch(
    "/:tokenId/reject",
    requireDoctorParticipant,
    opdTokenController.rejectAppointment
);

module.exports = router;
