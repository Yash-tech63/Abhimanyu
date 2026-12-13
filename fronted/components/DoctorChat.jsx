import React from "react";
import LiveConsultation from "./LiveConsultation";

/**
 * DoctorChat.jsx — doctor side of the live consultation.
 *
 * Thin wrapper around LiveConsultation (shared with the patient side):
 * real Socket.IO chat (persisted server-side) and WebRTC video call,
 * unlocked once this doctor has accepted the appointment.
 */
export default function DoctorChat({ token, onBack, initialCall = null }) {
    if (!token) return null;
    return (
        <LiveConsultation
            appointmentToken={token}
            role="doctor"
            onBack={onBack}
            initialOffer={initialCall?.offer || null}
        />
    );
}
