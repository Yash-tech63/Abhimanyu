// Ad-hoc end-to-end test for the REST/polling fallback (localhost).
require("dotenv").config();
const jwt = require("jsonwebtoken");

const BASE = "http://127.0.0.1:5001/api";
const PATIENT_ID = "6aa3921412d132a5ee82e6a4"; // Surbhi
const DOCTOR_ID = "6abea069abfa201443872754"; // Dr. Rahul Sharma
const TOKEN_ID = "6b142a571e8619ae6093e4d9"; // active consultation

const sign = (id) =>
    jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: "1h" });

const patient = sign(PATIENT_ID);
const doctor = sign(DOCTOR_ID);

const call = async (method, path, token, body) => {
    const res = await fetch(`${BASE}${path}`, {
        method,
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
        json = await res.json();
    } catch {
        /* ignore */
    }
    return { status: res.status, json };
};

(async () => {
    const results = {};

    results.incomingEmpty = await call("GET", "/opd/calls/incoming", doctor);

    const offer = { type: "offer", sdp: "v=0\r\no=- test-offer 2 IN IP4 127.0.0.1\r\n" };
    results.start = await call("POST", `/opd/${TOKEN_ID}/call/offer`, patient, { offer });

    results.incomingForDoctor = await call("GET", "/opd/calls/incoming", doctor);

    const answer = { type: "answer", sdp: "v=0\r\no=- test-answer 2 IN IP4 127.0.0.1\r\n" };
    results.answer = await call("POST", `/opd/${TOKEN_ID}/call/answer`, doctor, { answer });

    results.stateForPatient = await call("GET", `/opd/${TOKEN_ID}/call`, patient);

    results.ice = await call("POST", `/opd/${TOKEN_ID}/call/ice`, patient, {
        candidate: { candidate: "candidate:1 1 UDP 1 127.0.0.1 5000 typ host", sdpMid: "0" },
    });
    results.stateAfterIce = await call("GET", `/opd/${TOKEN_ID}/call`, doctor);

    results.message = await call("POST", `/opd/${TOKEN_ID}/messages`, patient, {
        message: `REST fallback test ${Date.now()}`,
    });
    results.messages = await call("GET", `/opd/${TOKEN_ID}/messages`, doctor);

    results.end = await call("POST", `/opd/${TOKEN_ID}/call/end`, patient);
    results.stateAfterEnd = await call("GET", `/opd/${TOKEN_ID}/call`, doctor);

    // Trim output
    const trim = (r) => ({
        status: r.status,
        ok: r.json?.success,
        message: r.json?.message,
        call: r.json?.call
            ? {
                status: r.json.call.status,
                callerRole: r.json.call.callerRole,
                offer: !!r.json.call.offer,
                answer: !!r.json.call.answer,
                candidates: r.json.call.candidates?.length,
            }
            : undefined,
        calls: r.json?.calls?.length,
        messages: r.json?.messages?.length,
    });

    console.log(
        JSON.stringify(
            Object.fromEntries(Object.entries(results).map(([k, v]) => [k, trim(v)])),
            null,
            2
        )
    );
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
