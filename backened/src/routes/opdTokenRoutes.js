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

// ------------------------------------------------------------------
// REST fallback for hosts that cannot keep a Socket.IO connection alive
// (Vercel serverless). The client switches to these when the socket
// fails, so chat and video calls keep working.
// ------------------------------------------------------------------
router.get(
    "/calls/incoming",
    verifyToken,
    opdTokenController.getIncomingCalls
);

router.post(
    "/:tokenId/messages",
    requireAppointmentParticipant,
    writeLimiter,
    opdTokenController.sendMessageRest
);

router.get(
    "/:tokenId/call",
    requireAppointmentParticipant,
    opdTokenController.getCallState
);

router.post(
    "/:tokenId/call/offer",
    requireAppointmentParticipant,
    writeLimiter,
    opdTokenController.startCallRest
);

router.post(
    "/:tokenId/call/answer",
    requireAppointmentParticipant,
    writeLimiter,
    opdTokenController.answerCallRest
);

router.post(
    "/:tokenId/call/ice",
    requireAppointmentParticipant,
    opdTokenController.addCallIceRest
);

router.post(
    "/:tokenId/call/end",
    requireAppointmentParticipant,
    opdTokenController.endCallRest
);

router.post(
    "/:tokenId/call/decline",
    requireAppointmentParticipant,
    opdTokenController.declineCallRest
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
