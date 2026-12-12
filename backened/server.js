require("dotenv").config();

const express =
    require("express");
const http = require("http");
const { Server } = require("socket.io");


const {
    corsMiddleware,
    rejectDisallowedPreflight,
    socketCorsOptions,
} = require("./src/config/cors");
const helmet = require('helmet');
const compression = require("compression");

const connectDB =
    require("./src/db/db");
const fs = require("fs");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const OPDToken = require("./src/models/OPDtoken.model");
const Patient = require("./src/models/Patient.model");
const Doctor = require("./src/models/doctor.model");

const { apiLimiter } = require("./src/middleware/rateLimit");
const { sanitizeRequest, checkSecurityConfig } = require("./src/middleware/security");

checkSecurityConfig();

const authRoutes =
    require("./src/routes/auth.routes");
const otpRoutes = require("./src/routes/otpRoutes")

const app =
    express();
const server = http.createServer(app);

// Basic hardening + proxy awareness (needed for correct req.ip behind
// Vercel/nginx, which in turn makes rate limiting work per real client).
app.disable("x-powered-by");
app.set("trust proxy", 1);

server.requestTimeout = 30_000;   // max time for a full request
server.headersTimeout = 35_000;   // must be > keepAliveTimeout
server.keepAliveTimeout = 5_000;

// Centralized CORS must run before helmet, rate-limiting, DB checks, and all routes
// so preflight OPTIONS and error responses always carry consistent CORS headers.
app.use(corsMiddleware);
app.use(rejectDisallowedPreflight);

app.use(
    helmet({
        // This is a JSON API (no HTML pages), so CSP is not needed.
        contentSecurityPolicy: false,
        crossOriginResourcePolicy: { policy: "cross-origin" },
    })
);

const io = new Server(server, {
    cors: socketCorsOptions,
    pingTimeout: 25_000,
    pingInterval: 20_000,
    maxHttpBufferSize: 1e6,
});
// Database Connection
// Connect lazily and retry: Atlas occasionally rejects the first handshake
// (network warm-up / IP allow-list). connectDB() caches its promise, so
// concurrent callers share one attempt, and a background retry loop keeps a
// long-running server self-healing instead of failing every request forever.
let dbReady = null;
const ensureDatabase = () => {
    if (mongoose.connection.readyState === 1) {
        return Promise.resolve(mongoose.connection);
    }
    if (!dbReady) {
        dbReady = connectDB().catch((error) => {
            // Clear the cache so the next caller retries.
            dbReady = null;
            throw error;
        });
    }
    return dbReady;
};

// Compress JSON responses (big win for list endpoints on slow networks).
app.use(compression());

// Cap request body size so a single client cannot exhaust memory.
app.use(express.json({ limit: "200kb" }));
app.use(express.urlencoded({ extended: false, limit: "50kb" }));

// Strip NoSQL operator keys ($ne, $gt, ...) from incoming data.
app.use(sanitizeRequest);

// Health checks for load balancers / uptime monitors (no DB required).
app.get("/health", (req, res) => {
    res.status(200).json({
        success: true,
        status: "ok",
        uptimeSeconds: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
    });
});

app.get("/ready", (req, res) => {
    const connected = mongoose.connection.readyState === 1;
    res.status(connected ? 200 : 503).json({
        success: connected,
        database: connected ? "connected" : "unavailable",
    });
});

// Global per-IP API shield. Endpoint-specific limiters are stricter.
app.use("/api", apiLimiter);

app.set("io", io);

// Ensure MongoDB is reachable before touching models. If it is still down,
// answer 503 quickly instead of letting Mongoose buffer for 10s and throw a
// confusing 500. Socket.IO traffic bypasses Express, so it is unaffected.
app.use(async (req, res, next) => {
    if (req.path === "/" || req.path === "/health" || req.path === "/ready") {
        return next();
    }
    try {
        await ensureDatabase();
        next();
    } catch (error) {
        console.error("Database unavailable:", error.message);
        res.status(503).json({
            message: "Database temporarily unavailable. Please retry.",
        });
    }
});

// ------------------------------------------------------------------
// Live consultation (chat + WebRTC signalling)
// - Every socket must authenticate with the same JWT used by REST
//   (patient token or doctor token, sent as handshake auth).
// - A socket may only join / message / call inside an appointment
//   room when it belongs to that appointment's patient or doctor.
// - Chat and calls are gated on the doctor having accepted the
//   appointment (status accepted/waiting/called/in-consultation).
// - Chat messages are persisted on the OPDToken so history survives
//   reloads; WebRTC offer/answer/ICE payloads are relayed opaquely.
// ------------------------------------------------------------------

const CONSULTATION_ACTIVE_STATUSES = [
    "accepted",
    "waiting",
    "called",
    "in-consultation",
];

const getSocketJwtSecret = () =>
    process.env.JWT_SECRET || "your_fallback_secret_key_32_chars_long";

const resolveSocketUser = async (socket) => {
    const headerToken = (socket.handshake.headers?.authorization || "")
        .replace(/^Bearer\s+/i, "");
    const token = socket.handshake.auth?.token || headerToken;
    if (!token) return null;

    const decoded = jwt.verify(token, getSocketJwtSecret());
    const userId = decoded.id || decoded._id;
    if (!userId) return null;

    const [doctor, patient] = await Promise.all([
        Doctor.findById(userId).select("_id").lean(),
        Patient.findById(userId).select("_id").lean(),
    ]);
    if (doctor) return { userId: String(userId), role: "doctor" };
    if (patient) return { userId: String(userId), role: "patient" };
    return null;
};

io.use(async (socket, next) => {
    try {
        const user = await resolveSocketUser(socket);
        if (!user) return next(new Error("Authentication error"));
        socket.data.userId = user.userId;
        socket.data.role = user.role;
        return next();
    } catch (error) {
        return next(new Error("Authentication error"));
    }
});

// Returns the OPDToken document iff the socket user is a participant.
// When `requireActive` is set, the consultation must also be unlocked
// (doctor accepted). Emits `socket_error` to the caller on failure.
const getAuthorizedAppointment = async (
    socket,
    tokenId,
    requireActive = false,
    includeMessages = false
) => {
    const fail = (message) => {
        socket.emit("socket_error", { tokenId, message });
        return null;
    };

    if (!tokenId || !mongoose.isValidObjectId(tokenId)) {
        return fail("Invalid appointment id");
    }

    const query = OPDToken.findById(tokenId);
    if (!includeMessages) {
        query.select("patientId doctorId status tokenNumber department");
    }
    const token = await query.lean();
    if (!token) return fail("Appointment not found");

    const isParticipant =
        String(token.patientId) === socket.data.userId ||
        String(token.doctorId) === socket.data.userId;
    if (!isParticipant) {
        return fail("You are not a participant of this appointment");
    }

    if (requireActive && !CONSULTATION_ACTIVE_STATUSES.includes(token.status)) {
        socket.emit("consultation_not_active", {
            tokenId,
            status: token.status,
            message: "Consultation unlocks after the doctor accepts the appointment",
        });
        return null;
    }

    return token;
};

// ------------------------------------------------------------------
// Ringing-call buffer
// The caller's offer + ICE candidates are kept for a short window so a
// callee who opens the consultation a moment after the ring can still
// connect. Without this, trickle-ICE candidates gathered before the
// callee joined the room would be lost and the call would never connect.
// ------------------------------------------------------------------
const RINGING_CALL_TTL_MS = 60_000;
const MAX_RINGING_CALLS = 500;
const MAX_ICE_CANDIDATES_BUFFER = 100;
const ringingCalls = new Map(); // tokenId -> { offer, from, senderRole, candidates, timer }

const clearRingingCall = (tokenId) => {
    const key = String(tokenId);
    const entry = ringingCalls.get(key);
    if (entry?.timer) clearTimeout(entry.timer);
    ringingCalls.delete(key);
};

const rememberRingingCall = (tokenId, data) => {
    clearRingingCall(tokenId);
    if (ringingCalls.size >= MAX_RINGING_CALLS) {
        const oldestKey = ringingCalls.keys().next().value;
        if (oldestKey !== undefined) clearRingingCall(oldestKey);
    }
    const key = String(tokenId);
    const timer = setTimeout(() => ringingCalls.delete(key), RINGING_CALL_TTL_MS);
    if (typeof timer.unref === "function") timer.unref();
    ringingCalls.set(key, { ...data, candidates: [], timer });
};

io.on("connection", (socket) => {
    console.log("Socket connected:", socket.id, socket.data.role, socket.data.userId);

    // Personal room: receives appointment_accepted/rejected even when
    // the consultation UI is not open.
    socket.join(`user_${socket.data.userId}`);

    // A call may already be ringing (e.g. the callee just reloaded or
    // opened the app). Tell the new socket about it right away.
    for (const [ringTokenId, entry] of ringingCalls) {
        if (!entry.calleeId) continue;
        if (String(entry.calleeId) !== String(socket.data.userId)) continue;
        socket.emit("incoming_call", {
            tokenId: String(ringTokenId),
            offer: entry.offer,
            fromRole: entry.senderRole,
            fromName:
                entry.callerName ||
                (entry.senderRole === "doctor" ? "Doctor" : "Patient"),
            tokenNumber: entry.tokenNumber,
            department: entry.department,
        });
    }

    socket.on("join_appointment", async ({ tokenId } = {}) => {
        const token = await getAuthorizedAppointment(socket, tokenId, false, true);
        if (!token) return;

        const room = `appointment_${token._id}`;
        await socket.join(room);

        // Re-deliver an unanswered call offer (and the ICE gathered so far)
        // so "Join call" from the global banner can still accept the call.
        const ringing = ringingCalls.get(String(token._id));
        if (ringing && ringing.from !== socket.id) {
            socket.emit("call_offer", {
                tokenId: String(token._id),
                offer: ringing.offer,
                from: ringing.from,
                senderRole: ringing.senderRole,
            });
            for (const candidate of ringing.candidates) {
                socket.emit("ice_candidate", {
                    tokenId: String(token._id),
                    candidate,
                    from: ringing.from,
                    senderRole: ringing.senderRole,
                });
            }
        }

        socket.emit("consultation_history", {
            tokenId: token._id,
            status: token.status,
            isActive: CONSULTATION_ACTIVE_STATUSES.includes(token.status),
            messages: token.messages || [],
        });
        socket.emit("appointment_status", {
            tokenId: token._id,
            status: token.status,
        });
    });

    socket.on("send_message", async ({ tokenId, message } = {}) => {
        const text = typeof message === "string" ? message.trim() : "";
        if (!text) return;
        if (text.length > 2000) {
            socket.emit("socket_error", { tokenId, message: "Message is too long" });
            return;
        }

        const token = await getAuthorizedAppointment(socket, tokenId, true);
        if (!token) return;

        const entry = {
            senderId: socket.data.userId,
            senderRole: socket.data.role,
            message: text,
        };

        let savedMessage = { ...entry, createdAt: new Date() };
        try {
            // Atomic push avoids lost messages when two messages arrive at
            // the same time, and $slice keeps the stored history bounded.
            const updated = await OPDToken.findByIdAndUpdate(
                token._id,
                {
                    $push: {
                        messages: {
                            $each: [entry],
                            $slice: -200,
                        },
                    },
                },
                {
                    new: true,
                    projection: { messages: { $slice: -1 } },
                }
            ).lean();

            if (updated?.messages?.length) {
                savedMessage = updated.messages[0];
            }
        } catch (error) {
            // Chat must not silently die on a DB hiccup: still broadcast.
            console.error("Persist consultation message error:", error);
        }

        io.to(`appointment_${token._id}`).emit("receive_message", {
            tokenId: token._id,
            _id: savedMessage._id,
            id: savedMessage._id,
            message: savedMessage.message,
            text: savedMessage.message,
            sender: savedMessage.senderRole,
            senderRole: savedMessage.senderRole,
            senderId: savedMessage.senderId,
            createdAt: savedMessage.createdAt,
        });
    });

    socket.on("call_offer", async ({ tokenId, offer } = {}) => {
        if (!offer) return;
        const token = await getAuthorizedAppointment(socket, tokenId, true);
        if (!token) return;

        // Buffer the offer + any ICE gathered from now on so a callee who
        // opens the consultation a moment later can still connect.
        rememberRingingCall(token._id, {
            offer,
            from: socket.id,
            senderRole: socket.data.role,
        });

        socket.to(`appointment_${token._id}`).emit("call_offer", {
            tokenId: String(token._id),
            offer,
            from: socket.id,
            senderRole: socket.data.role,
        });

        // Notify the other participant even when their consultation room is
        // closed, so the app can show a global incoming-call banner.
        // `.except(appointment room)` avoids double banners for users who
        // already have the consultation open (they get `call_offer` above).
        const calleeId =
            socket.data.role === "doctor"
                ? String(token.patientId)
                : String(token.doctorId);
        let callerName = socket.data.role === "doctor" ? "Doctor" : "Patient";
        try {
            const CallerModel = socket.data.role === "doctor" ? Doctor : Patient;
            const caller = await CallerModel.findById(socket.data.userId)
                .select("name")
                .lean();
            if (caller?.name) callerName = caller.name;
        } catch {
            /* the name is cosmetic */
        }

        // Extra data lets a client that connects mid-ring be told about
        // this call (see the connection handler).
        const ringing = ringingCalls.get(String(token._id));
        if (ringing) {
            ringing.calleeId = calleeId;
            ringing.callerRole = socket.data.role;
            ringing.callerName = callerName;
            ringing.patientId = String(token.patientId);
            ringing.doctorId = String(token.doctorId);
            ringing.tokenNumber = token.tokenNumber;
            ringing.department = token.department;
        }

        io.to(`user_${calleeId}`)
            .except(`appointment_${token._id}`)
            .emit("incoming_call", {
                tokenId: String(token._id),
                offer,
                fromRole: socket.data.role,
                fromName: callerName,
                tokenNumber: token.tokenNumber,
                department: token.department,
            });

        if (token.status === "accepted") {
            // Atomic transition; $min keeps the earliest start time.
            const updated = await OPDToken.findOneAndUpdate(
                { _id: token._id, status: "accepted" },
                {
                    $set: { status: "in-consultation" },
                    $min: { consultationStartedAt: new Date() },
                },
                { new: true, projection: { status: 1 } }
            ).lean();

            if (updated) {
                io.to(`appointment_${token._id}`).emit("appointment_status", {
                    tokenId: token._id,
                    status: updated.status,
                });
            }
        }
    });

    socket.on("call_answer", async ({ tokenId, answer } = {}) => {
        if (!answer) return;
        const token = await getAuthorizedAppointment(socket, tokenId, true);
        if (!token) return;

        clearRingingCall(token._id);

        socket.to(`appointment_${token._id}`).emit("call_answer", {
            tokenId: String(token._id),
            answer,
            from: socket.id,
            senderRole: socket.data.role,
        });
    });

    socket.on("ice_candidate", async ({ tokenId, candidate } = {}) => {
        if (!candidate) return;
        const token = await getAuthorizedAppointment(socket, tokenId, true);
        if (!token) return;

        // Keep the caller's candidates so they can be replayed to a callee
        // that joins the room after the ring (bounded to prevent memory leaks).
        const ringing = ringingCalls.get(String(token._id));
        if (
            ringing &&
            ringing.from === socket.id &&
            ringing.candidates.length < MAX_ICE_CANDIDATES_BUFFER
        ) {
            ringing.candidates.push(candidate);
        }

        socket.to(`appointment_${token._id}`).emit("ice_candidate", {
            tokenId: String(token._id),
            candidate,
            from: socket.id,
            senderRole: socket.data.role,
        });
    });

    socket.on("call_rejected", async ({ tokenId } = {}) => {
        const token = await getAuthorizedAppointment(socket, tokenId);
        if (!token) return;

        clearRingingCall(token._id);

        socket.to(`appointment_${token._id}`).emit("call_rejected", {
            tokenId: String(token._id),
            from: socket.id,
            senderRole: socket.data.role,
        });

        // Stop any global incoming-call banner on the caller's side.
        const otherUserId =
            socket.data.role === "doctor"
                ? String(token.patientId)
                : String(token.doctorId);
        io.to(`user_${otherUserId}`)
            .except(`appointment_${token._id}`)
            .emit("incoming_call_cancelled", { tokenId: String(token._id) });
    });

    socket.on("end_call", async ({ tokenId } = {}) => {
        const token = await getAuthorizedAppointment(socket, tokenId);
        if (!token) return;

        clearRingingCall(token._id);

        socket.to(`appointment_${token._id}`).emit("call_ended", {
            tokenId: String(token._id),
            from: socket.id,
            senderRole: socket.data.role,
        });

        // If the callee never opened the consultation room, clear the
        // global banner and stop the ringtone.
        const otherUserId =
            socket.data.role === "doctor"
                ? String(token.patientId)
                : String(token.doctorId);
        io.to(`user_${otherUserId}`)
            .except(`appointment_${token._id}`)
            .emit("incoming_call_cancelled", { tokenId: String(token._id) });
    });

    socket.on("error", (err) => {
        console.error("Socket error:", socket.id, err?.message || err);
    });

    socket.on("disconnect", () => {
        // If the caller vanished mid-ring, stop the banner on the callee.
        for (const [ringTokenId, entry] of ringingCalls) {
            if (entry.from !== socket.id) continue;
            clearRingingCall(ringTokenId);
            if (entry.calleeId) {
                io.to(`user_${entry.calleeId}`).emit(
                    "incoming_call_cancelled",
                    { tokenId: ringTokenId }
                );
            }
        }
        console.log("Socket disconnected:", socket.id);
    });
});


// Request logging is useful in development but expensive at scale.
if (process.env.NODE_ENV !== "production" || process.env.LOG_REQUESTS === "true") {
    app.use((req, res, next) => {
        console.log("REQUEST:", req.method, req.originalUrl);
        next();
    });
}
const reportRoutes =
    require("./src/routes/reportRoutes");
app.use(
    "/api/reports",
    reportRoutes
);
const path = require("path");




// Test API
app.get(
    "/",
    (req, res) => {
        res.json({
            success: true,
            message:
                "Abhimanyu Backend Running"
        });
    }
);

// Auth API
app.use(
    "/api/auth",
    authRoutes
);

// OTP API
app.use(
    '/api/otp',
    otpRoutes
);
const opdTokenRoutes = require('./src/routes/opdTokenRoutes')
app.use('/api/opd', opdTokenRoutes)

const doctorRoutes = require("./src/routes/doctor.routes");
app.use("/api/doctors", doctorRoutes);




// 404
app.use(
    (req, res) => {
        res.status(404).json({
            success: false,
            message:
                "Route not found"
        });
    }
);

// Central error handler. Never leak internal details on 5xx.
app.use((err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }

    const status = err.status || err.statusCode || 500;

    if (status >= 500) {
        console.error("UNHANDLED ERROR:", err);
    }

    return res.status(status).json({
        success: false,
        message:
            status >= 500
                ? "Internal server error"
                : err.message || "Request failed",
    });
});



if (require.main === module) {
    const PORT = process.env.PORT || 5000;

    // Listen on the HTTP server that Socket.IO is attached to —
    // app.listen() would leave io with no listening socket.
    server.listen(PORT, () => {
        console.log(`Server running on port ${PORT}`);

        // Keep trying to establish the database connection in the
        // background so a transient Atlas failure does not need a restart.
        const retryDatabase = () =>
            ensureDatabase().catch(() => {
                setTimeout(retryDatabase, 3000);
            });
        retryDatabase();
    });

    // Graceful shutdown: stop accepting connections, then close Mongo.
    let shuttingDown = false;
    const shutdown = (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`${signal} received. Shutting down gracefully...`);

        io.close();
        server.close(() => {
            mongoose.connection
                .close(false)
                .catch(() => {})
                .finally(() => process.exit(0));
        });

        // Force-exit if something hangs.
        setTimeout(() => process.exit(1), 10_000).unref();
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
}

// Vercel invokes an exported (req, res) handler. Feed those requests through
// the HTTP server that Socket.IO is attached to, otherwise /socket.io/* would
// only reach Express and return 404. Locally the same server is used by
// server.listen() above.
const vercelHandler = (req, res) => server.emit("request", req, res);

module.exports = vercelHandler;
module.exports.app = app;
module.exports.server = server;
