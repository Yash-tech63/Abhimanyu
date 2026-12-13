import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { io } from "socket.io-client";
import api, { SERVER_URL, SOCKET_OPTIONS, getAuthToken } from "../services/api";
import {
  requestNotificationPermission,
  setOpenConsultation,
  showCallNotification,
  startRingtone,
  stopRingtone,
} from "../services/callAlerts";

/**
 * LiveConsultation.jsx
 *
 * Real-time consultation room for one accepted OPD appointment.
 * Used by BOTH sides (role="patient" | role="doctor"):
 *  - Chat: Socket.IO room `appointment_<tokenId>`, persisted on the
 *    OPDToken server-side (history is restored on mount/reconnect).
 *  - Video: WebRTC peer connection with offer/answer/ICE relayed
 *    through the same Socket.IO room. Either side can start a call;
 *    the other side gets an incoming-call banner.
 *
 * Chat/calls only work once the appointment status is accepted (or
 * waiting/called/in-consultation). The server enforces this too, not
 * just the UI.
 */

const ACTIVE_STATUSES = ["accepted", "waiting", "called", "in-consultation"];

// Vercel (serverless) cannot keep a Socket.IO connection open, so the room
// switches to HTTP polling. Set localStorage.abhimanyu_realtime = "rest" to
// force this mode locally for testing.
const FORCE_REST_MODE = () => {
  try {
    return localStorage.getItem("abhimanyu_realtime") === "rest";
  } catch {
    return false;
  }
};

// Any host other than a local dev server is assumed to be a serverless
// deployment (Vercel), where Socket.IO sessions cannot survive between
// requests. There the room talks to the server over REST from the start
// instead of waiting for a socket failure — a socket that *appears* to
// connect but drops every later request would silently lose call answers
// and chat messages.
const USE_REST_BY_DEFAULT = () => {
  if (FORCE_REST_MODE()) return true;
  try {
    return !["localhost", "127.0.0.1", "::1", ""].includes(
      window.location.hostname
    );
  } catch {
    return false;
  }
};

const decodeTokenUserId = (token) => {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return "";
    const padded = part.replace(/-/g, "+").replace(/_/g, "/");
    const json = JSON.parse(atob(padded));
    return String(json.id || json._id || "");
  } catch {
    return "";
  }
};

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

const formatStatus = (status) =>
  String(status || "booked").replace(/-/g, " ");

const formatTime = (value) => {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

const formatDuration = (secs) => {
  const m = Math.floor(secs / 60).toString().padStart(2, "0");
  const s = (secs % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
};

const describeMediaError = (error) => {
  const name = error?.name || "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Camera/microphone permission was blocked. Allow access in your browser, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "No camera or microphone was found on this device.";
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return "Your camera/microphone is in use by another app. Close it and retry.";
  }
  return (
    error?.message ||
    "Could not start the call. Please allow camera/microphone access."
  );
};

const normalizeMessage = (raw) => {
  if (!raw) return null;
  const text = raw.message || raw.text || "";
  if (!text) return null;
  return {
    _id: raw._id || raw.id || null,
    message: text,
    senderRole: raw.senderRole || raw.sender || "",
    senderId: raw.senderId ? String(raw.senderId) : "",
    createdAt: raw.createdAt || new Date().toISOString(),
  };
};

const mergeMessages = (existing, incoming) => {
  const byKey = new Map();
  const keyOf = (m) =>
    m._id ? `id:${m._id}` : `c:${m.senderId}|${m.createdAt}|${m.message}`;
  [...existing, ...incoming].forEach((item) => {
    const normalized = normalizeMessage(item);
    if (normalized) byKey.set(keyOf(normalized), normalized);
  });
  return [...byKey.values()].sort(
    (a, b) => new Date(a.createdAt) - new Date(b.createdAt)
  );
};

export default function LiveConsultation({
  appointmentToken,
  role = "patient",
  onBack,
  onClose,
  // Used when the patient accepts a call from the global incoming-call
  // popup: the offer/ICE were received on the ProfileView socket, and the
  // camera stream was requested inside the Accept click (user gesture).
  initialOffer = null,
  initialCandidates = [],
  initialStream = null,
}) {
  const tokenId =
    appointmentToken?._id || appointmentToken?.id || appointmentToken?.tokenId;

  const authToken = getAuthToken(role);
  const myUserId = decodeTokenUserId(authToken);
  const authHeadersRef = useRef(
    authToken ? { Authorization: `Bearer ${authToken}` } : undefined
  );
  authHeadersRef.current = authToken
    ? { Authorization: `Bearer ${authToken}` }
    : undefined;

  const otherParty =
    role === "doctor"
      ? appointmentToken?.patientId && typeof appointmentToken.patientId === "object"
        ? appointmentToken.patientId
        : null
      : appointmentToken?.doctorId && typeof appointmentToken.doctorId === "object"
        ? appointmentToken.doctorId
        : null;
  const otherName =
    otherParty?.name ||
    (role === "doctor"
      ? appointmentToken?.patientName || "Patient"
      : appointmentToken?.doctorName || "Doctor");
  const metaParts = [
    appointmentToken?.department,
    role === "doctor"
      ? otherParty?.phone || otherParty?.email
      : otherParty?.specialization,
  ].filter(Boolean);
  const otherMeta = [...new Set(metaParts)].join(" · ");

  const [status, setStatus] = useState(appointmentToken?.status || "booked");
  const isActive = ACTIVE_STATUSES.includes(String(status).toLowerCase());

  const [messages, setMessages] = useState([]);
  const [chatInput, setChatInput] = useState("");
  const [socketConnected, setSocketConnected] = useState(() =>
    USE_REST_BY_DEFAULT()
  );
  // True when the room is running on the HTTP polling fallback instead of
  // Socket.IO (serverless deployments such as Vercel).
  const [restMode, setRestMode] = useState(() => USE_REST_BY_DEFAULT());
  const restModeRef = useRef(USE_REST_BY_DEFAULT());
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const [callState, setCallState] = useState("idle"); // idle|calling|incoming|connecting|connected
  const [remoteActive, setRemoteActive] = useState(false);
  const [hasLocalStream, setHasLocalStream] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isVideoOff, setIsVideoOff] = useState(false);
  const [callDuration, setCallDuration] = useState(0);

  const socketRef = useRef(null);
  const peerConnectionRef = useRef(null);
  const localStreamRef = useRef(null);
  const remoteStreamRef = useRef(null);
  const localVideoRef = useRef(null);
  const remoteVideoRef = useRef(null);
  const messagesEndRef = useRef(null);
  const incomingOfferRef = useRef(initialOffer || null);
  // SDP of the offer we already answered/accepted. The server re-delivers the
  // offer when we join the room (for calls opened from the global banner), so
  // this lets us ignore the duplicate instead of rejecting our own call.
  const acceptedOfferSdpRef = useRef(null);
  // Set once the caller has applied the answer received from polling.
  const answerAppliedRef = useRef(false);
  // ICE candidates already applied/queued from polling.
  const seenIceRef = useRef(new Set());
  // REST mode: candidates gathered before the offer/answer is stored on the
  // server (the CallSession document does not exist yet) are buffered here.
  const restIceQueueRef = useRef([]);
  const restSessionReadyRef = useRef(false);
  const pendingIceRef = useRef(
    Array.isArray(initialCandidates) ? [...initialCandidates] : []
  );
  // Stream requested by the parent during the Accept click (keeps the
  // getUserMedia call inside a user gesture for stricter browsers).
  const initialStreamRef = useRef(initialStream || null);
  // If the component mounts with an offer, answer automatically once the
  // socket has joined the appointment room (or polling mode is active).
  const autoAcceptRef = useRef(Boolean(initialOffer));
  // Latest acceptCall implementation, so the polling transport (started once)
  // always calls the current version without re-running its interval.
  const acceptCallRef = useRef(null);
  const callStateRef = useRef("idle");
  const statusRef = useRef(status);

  // Tell the global (App-level) call listener that this room is open, so it
  // does not show a second banner while this window handles the call.
  useEffect(() => {
    setOpenConsultation(tokenId);
    return () => setOpenConsultation(null);
  }, [tokenId]);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const updateCallState = useCallback((next) => {
    callStateRef.current = next;
    setCallState(next);
    if (next === "idle") setCallDuration(0);
  }, []);

  const appendMessages = useCallback((incoming) => {
    const list = (Array.isArray(incoming) ? incoming : [incoming])
      .map(normalizeMessage)
      .filter(Boolean);
    if (list.length) {
      setMessages((prev) => mergeMessages(prev, list));
    }
  }, []);

  // Socket.IO is unusable on serverless hosts (Vercel). When the socket
  // cannot connect, transparently switch to the REST/polling transport.
  const enableRestFallback = useCallback(() => {
    if (restModeRef.current) return;
    restModeRef.current = true;
    setRestMode(true);
    setSocketConnected(true);
    setError("");
    // An offer may have been handed over by the global call banner; answer it
    // now that polling is available.
    if (autoAcceptRef.current && incomingOfferRef.current) {
      autoAcceptRef.current = false;
      setTimeout(() => acceptCallRef.current?.(), 0);
    }
  }, []);

  // True when a request should go over HTTP instead of the socket.
  const useRestTransport = useCallback(
    () => restModeRef.current || !socketRef.current?.connected,
    []
  );

  const applyRemoteCandidate = useCallback(async (candidate) => {
    if (!candidate) return;
    const pc = peerConnectionRef.current;
    if (!pc || pc.remoteDescription == null) {
      pendingIceRef.current.push(candidate);
      return;
    }
    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {
      /* stale candidate — ignore */
    }
  }, []);

  // REST mode: send the candidates buffered before the CallSession existed.
  const flushRestIceQueue = useCallback(() => {
    restSessionReadyRef.current = true;
    const queue = restIceQueueRef.current;
    restIceQueueRef.current = [];
    queue.forEach((candidate) => {
      api
        .post(
          `/opd/${tokenId}/call/ice`,
          { candidate },
          { headers: authHeadersRef.current }
        )
        .catch(() => { });
    });
  }, [tokenId]);

  // ---- media helpers -------------------------------------------------

  const ensureLocalStream = useCallback(async () => {
    if (localStreamRef.current) return localStreamRef.current;

    // Adopt a stream the parent already obtained during the Accept click.
    if (initialStreamRef.current) {
      const stream = initialStreamRef.current;
      initialStreamRef.current = null;
      localStreamRef.current = stream;
      setHasLocalStream(true);
      setIsVideoOff(false);
      setIsMuted(false);
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
        localVideoRef.current.play().catch(() => { });
      }
      return stream;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Camera/microphone is not supported in this browser.");
    }
    // Some webcams/drivers refuse 720p or a second tab, so degrade instead of
    // failing the whole call: full quality -> default video -> audio only.
    const attempts = [
      {
        video: {
          facingMode: "user",
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: { echoCancellation: true, noiseSuppression: true },
      },
      {
        video: true,
        audio: { echoCancellation: true, noiseSuppression: true },
      },
      { audio: { echoCancellation: true, noiseSuppression: true } },
    ];
    let stream = null;
    let lastError = null;
    for (const constraints of attempts) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (mediaError) {
        lastError = mediaError;
        if (
          mediaError?.name === "NotAllowedError" ||
          mediaError?.name === "SecurityError"
        ) {
          // Permission was blocked: asking again will not help.
          throw mediaError;
        }
      }
    }
    if (!stream) throw lastError || new Error("Camera/microphone unavailable.");
    const hasVideo = stream.getVideoTracks().length > 0;
    localStreamRef.current = stream;
    setHasLocalStream(true);
    setIsVideoOff(!hasVideo);
    setIsMuted(false);
    if (!hasVideo) {
      setNotice("Camera is busy — you joined with audio only.");
    }
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = stream;
      localVideoRef.current.play().catch(() => { });
    }
    return stream;
  }, []);

  const cleanupPeerConnection = useCallback(() => {
    if (peerConnectionRef.current) {
      // Closing the connection detaches its handlers; EventTarget's
      // removeEventListener() needs (type, listener) and cannot be called bare.
      peerConnectionRef.current.onicecandidate = null;
      peerConnectionRef.current.ontrack = null;
      peerConnectionRef.current.onconnectionstatechange = null;
      peerConnectionRef.current.close();
      peerConnectionRef.current = null;
    }
    if (remoteStreamRef.current) {
      remoteStreamRef.current.getTracks().forEach((track) => track.stop());
      remoteStreamRef.current = null;
    }
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    pendingIceRef.current = [];
    // Do NOT clear incomingOfferRef here: createPeerConnection() calls this
    // while accepting a call and the offer is still needed to answer it.
    setRemoteActive(false);
  }, []);

  // Releases the camera/mic so a later call (or another tab) can use them.
  const releaseLocalStream = useCallback(() => {
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    }
    if (localVideoRef.current) localVideoRef.current.srcObject = null;
    setHasLocalStream(false);
    setIsVideoOff(false);
    setIsMuted(false);
  }, []);

  const resetCallState = useCallback(
    (noticeText) => {
      stopRingtone();
      acceptedOfferSdpRef.current = null;
      answerAppliedRef.current = false;
      incomingOfferRef.current = null;
      restIceQueueRef.current = [];
      restSessionReadyRef.current = false;
      releaseLocalStream();
      cleanupPeerConnection();
      updateCallState("idle");
      if (noticeText) setNotice(noticeText);
    },
    [cleanupPeerConnection, releaseLocalStream, updateCallState]
  );

  const createPeerConnection = useCallback(
    (stream) => {
      cleanupPeerConnection();
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      peerConnectionRef.current = pc;

      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        const candidate = event.candidate.toJSON
          ? event.candidate.toJSON()
          : event.candidate;
        if (restModeRef.current || !socketRef.current?.connected) {
          // The CallSession may not exist yet (offer/answer not saved), so
          // buffer until the signalling request succeeds.
          if (!restSessionReadyRef.current) {
            restIceQueueRef.current.push(candidate);
            return;
          }
          api
            .post(
              `/opd/${tokenId}/call/ice`,
              { candidate },
              { headers: authHeadersRef.current }
            )
            .catch(() => { });
          return;
        }
        socketRef.current.emit("ice_candidate", { tokenId, candidate });
      };

      pc.ontrack = (event) => {
        if (event.streams && event.streams[0]) {
          remoteStreamRef.current = event.streams[0];
        } else {
          if (!remoteStreamRef.current) {
            remoteStreamRef.current = new MediaStream();
          }
          remoteStreamRef.current.addTrack(event.track);
        }
        if (remoteVideoRef.current) {
          remoteVideoRef.current.srcObject = remoteStreamRef.current;
          remoteVideoRef.current.play().catch(() => { });
        }
        // Audio-only calls still show the avatar placeholder, not a black box.
        if (event.track?.kind === "video") setRemoteActive(true);
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "connected") {
          updateCallState("connected");
          setNotice("");
        } else if (
          ["failed", "closed"].includes(pc.connectionState) &&
          callStateRef.current !== "idle"
        ) {
          cleanupPeerConnection();
          updateCallState("idle");
          setNotice("Call ended.");
        }
      };

      return pc;
    },
    [tokenId, cleanupPeerConnection, updateCallState]
  );

  const flushPendingIce = useCallback(async () => {
    const pc = peerConnectionRef.current;
    if (!pc || pc.remoteDescription == null) return;
    const queued = pendingIceRef.current.splice(0);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        /* stale candidate — ignore */
      }
    }
  }, []);

  const endCall = useCallback(
    (notify = true) => {
      if (notify) {
        if (useRestTransport()) {
          api
            .post(`/opd/${tokenId}/call/end`, {}, { headers: authHeadersRef.current })
            .catch(() => { });
        } else {
          socketRef.current?.emit("end_call", { tokenId });
        }
      }
      stopRingtone();
      incomingOfferRef.current = null;
      answerAppliedRef.current = false;
      restIceQueueRef.current = [];
      restSessionReadyRef.current = false;
      releaseLocalStream();
      cleanupPeerConnection();
      updateCallState("idle");
    },
    [
      tokenId,
      cleanupPeerConnection,
      releaseLocalStream,
      updateCallState,
      useRestTransport,
    ]
  );

  // ---- call actions ----------------------------------------------------

  const startCall = async () => {
    setError("");
    setNotice("");
    acceptedOfferSdpRef.current = null;
    answerAppliedRef.current = false;
    requestNotificationPermission();
    try {
      const stream = await ensureLocalStream();
      const pc = createPeerConnection(stream);
      restIceQueueRef.current = [];
      restSessionReadyRef.current = false;
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      updateCallState("calling");
      if (useRestTransport()) {
        api
          .post(
            `/opd/${tokenId}/call/offer`,
            { offer: pc.localDescription },
            { headers: authHeadersRef.current }
          )
          .then(() => flushRestIceQueue())
          .catch((callError) => {
            updateCallState("idle");
            setError(
              callError.response?.data?.message ||
              "Could not start the call. Please retry."
            );
          });
      } else {
        socketRef.current?.emit("call_offer", {
          tokenId,
          offer: pc.localDescription,
        });
      }
      setNotice(
        role === "doctor"
          ? "Calling patient… they will see an incoming-call prompt."
          : "Calling doctor… please wait for them to accept."
      );
    } catch (callError) {
      updateCallState("idle");
      setError(describeMediaError(callError));
    }
  };

  const acceptCall = async () => {
    setError("");
    requestNotificationPermission();
    stopRingtone();
    const offer = incomingOfferRef.current;
    if (!offer) {
      setError("This call is no longer available. Ask the other side to call again.");
      return;
    }
    // Remember which offer we are answering before the first await, so the
    // server's re-delivered copy (sent right after join) is ignored.
    acceptedOfferSdpRef.current = offer.sdp || null;
    try {
      const stream = await ensureLocalStream();
      if (useRestTransport()) {
        restIceQueueRef.current = [];
      }
      // createPeerConnection() -> cleanupPeerConnection() resets
      // pendingIceRef, so keep the candidates that arrived while ringing.
      const bufferedIce = pendingIceRef.current.slice();
      const pc = createPeerConnection(stream);
      pendingIceRef.current = bufferedIce;
      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      // The offer is consumed once applied; later cleanup is free to reset.
      incomingOfferRef.current = null;
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await flushPendingIce();
      updateCallState("connecting");
      if (useRestTransport()) {
        api
          .post(
            `/opd/${tokenId}/call/answer`,
            { answer: pc.localDescription },
            { headers: authHeadersRef.current }
          )
          .then(() => flushRestIceQueue())
          .catch(() => {
            setError("Could not answer the call. Please retry.");
          });
      } else {
        socketRef.current?.emit("call_answer", {
          tokenId,
          answer: pc.localDescription,
        });
      }
      setNotice("Connecting…");
    } catch (callError) {
      // If the offer is still in hand (media/permission failure) go back to
      // the incoming banner so the user can retry the Accept.
      acceptedOfferSdpRef.current = null;
      updateCallState(incomingOfferRef.current ? "incoming" : "idle");
      cleanupPeerConnection();
      setError(describeMediaError(callError));
    }
  };
  acceptCallRef.current = acceptCall;

  const declineCall = () => {
    if (useRestTransport()) {
      api
        .post(`/opd/${tokenId}/call/decline`, {}, { headers: authHeadersRef.current })
        .catch(() => { });
    } else {
      socketRef.current?.emit("call_rejected", { tokenId });
    }
    stopRingtone();
    acceptedOfferSdpRef.current = null;
    incomingOfferRef.current = null;
    cleanupPeerConnection();
    updateCallState("idle");
    setNotice("Call declined.");
  };

  const toggleMute = async () => {
    try {
      const stream = await ensureLocalStream();
      const nextMuted = !isMuted;
      stream.getAudioTracks().forEach((track) => {
        track.enabled = !nextMuted;
      });
      setIsMuted(nextMuted);
    } catch (callError) {
      setError(describeMediaError(callError));
    }
  };

  const toggleVideo = async () => {
    try {
      const stream = await ensureLocalStream();
      const nextOff = !isVideoOff;
      stream.getVideoTracks().forEach((track) => {
        track.enabled = !nextOff;
      });
      setIsVideoOff(nextOff);
    } catch (callError) {
      setError(describeMediaError(callError));
    }
  };

  // ---- socket + history ------------------------------------------------

  useEffect(() => {
    if (!tokenId) return undefined;

    const headers = authToken
      ? { Authorization: `Bearer ${authToken}` }
      : undefined;

    // History over REST (works even before/without the socket).
    api
      .get(`/opd/${tokenId}/messages`, { headers })
      .then((response) => {
        appendMessages(response.data?.messages || []);
        if (response.data?.status) setStatus(response.data.status);
      })
      .catch((historyError) => {
        console.warn("Consultation history load failed:", historyError);
      });

    // Serverless hosts (Vercel) cannot hold a Socket.IO connection. Start in
    // polling mode immediately on any non-local host (or when forced).
    if (USE_REST_BY_DEFAULT()) {
      enableRestFallback();
      return () => {
        stopRingtone();
        cleanupPeerConnection();
        if (localStreamRef.current) {
          localStreamRef.current.getTracks().forEach((track) => track.stop());
          localStreamRef.current = null;
        }
        callStateRef.current = "idle";
      };
    }

    const socket = io(SERVER_URL, {
      ...SOCKET_OPTIONS,
      auth: { token: authToken || "" },
    });
    socketRef.current = socket;

    // If no real connection is established in a few seconds, assume the host
    // dropped the socket and switch to HTTP polling.
    let restTimer;
    restTimer = setTimeout(() => {
      enableRestFallback();
    }, 7000);

    socket.on("connect", () => {
      clearTimeout(restTimer);
      if (restModeRef.current) {
        // The room already switched to the REST transport (serverless host
        // briefly reported a connection). Stay on polling so a flapping
        // socket cannot drop the call mid-way.
        setSocketConnected(true);
        return;
      }
      setSocketConnected(true);
      setError("");
      socket.emit("join_appointment", { tokenId });

      // Accepted from the global incoming-call popup: the offer is already
      // in hand, so answer as soon as we have joined the room.
      if (autoAcceptRef.current && incomingOfferRef.current) {
        autoAcceptRef.current = false;
        acceptCall();
      }
    });

    socket.on("disconnect", () => setSocketConnected(false));

    socket.on("connect_error", () => {
      clearTimeout(restTimer);
      setSocketConnected(false);
      // Stop retrying a transport the host cannot serve and use polling.
      enableRestFallback();
      try {
        socket.disconnect();
      } catch {
        /* ignore */
      }
    });

    socket.on("consultation_history", (payload) => {
      appendMessages(payload?.messages || []);
      if (payload?.status) setStatus(payload.status);
    });

    socket.on("appointment_status", (payload) => {
      if (payload?.status) setStatus(payload.status);
    });

    socket.on("appointment_accepted", (payload) => {
      const nextStatus = payload?.token?.status || "accepted";
      setStatus(nextStatus);
      setNotice("Appointment accepted — you can now chat and start a video call.");
    });

    socket.on("appointment_rejected", (payload) => {
      setStatus("rejected");
      setNotice(payload?.reason || "This appointment was rejected by the doctor.");
    });

    socket.on("receive_message", (payload) => {
      appendMessages([payload]);
    });

    socket.on("message_error", (payload) => {
      setError(payload?.message || "Message could not be sent.");
    });

    socket.on("consultation_not_active", (payload) => {
      if (payload?.status) setStatus(payload.status);
      setNotice(
        payload?.message ||
        "Consultation unlocks after the doctor accepts the appointment."
      );
    });

    socket.on("socket_error", (payload) => {
      setError(payload?.message || "Live consultation error.");
    });

    socket.on("call_offer", async ({ offer, senderRole } = {}) => {
      if (!offer) return;
      // The server re-delivers the offer we already answered when we joined
      // the room. Ignore that duplicate instead of rejecting the call.
      if (offer.sdp && offer.sdp === acceptedOfferSdpRef.current) return;
      if (callStateRef.current === "idle") {
        incomingOfferRef.current = offer;
        updateCallState("incoming");
        setNotice("Incoming video call…");
        startRingtone();
        showCallNotification({
          title: "Incoming video call",
          body: `${otherName} is calling you. Open the consultation to accept.`,
        });
      } else if (callStateRef.current === "incoming") {
        // Same offer re-delivered after reopening the room — refresh it
        // instead of rejecting our own incoming call.
        incomingOfferRef.current = offer;
      } else if (callStateRef.current === "calling" && role === "doctor") {
        // Glare: both sides called at once — the doctor yields and
        // treats the patient's offer as the incoming call.
        cleanupPeerConnection();
        incomingOfferRef.current = offer;
        updateCallState("incoming");
        setNotice("Incoming video call…");
        startRingtone();
        showCallNotification({
          title: "Incoming video call",
          body: `${otherName} is calling you. Open the consultation to accept.`,
        });
      } else {
        socket.emit("call_rejected", { tokenId });
      }
    });

    socket.on("call_answer", async ({ answer } = {}) => {
      const pc = peerConnectionRef.current;
      if (!pc || !answer) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        await flushPendingIce();
        updateCallState("connecting");
      } catch (answerError) {
        console.warn("Failed to apply call answer:", answerError);
      }
    });

    socket.on("ice_candidate", async ({ candidate } = {}) => {
      if (!candidate) return;
      const pc = peerConnectionRef.current;
      if (!pc || pc.remoteDescription == null) {
        pendingIceRef.current.push(candidate);
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        /* stale candidate — ignore */
      }
    });

    socket.on("call_ended", () => {
      stopRingtone();
      acceptedOfferSdpRef.current = null;
      incomingOfferRef.current = null;
      cleanupPeerConnection();
      updateCallState("idle");
      setNotice("Call ended.");
    });

    socket.on("call_rejected", () => {
      stopRingtone();
      acceptedOfferSdpRef.current = null;
      incomingOfferRef.current = null;
      cleanupPeerConnection();
      updateCallState("idle");
      setNotice("Call declined.");
    });

    return () => {
      stopRingtone();
      socket.disconnect();
      socketRef.current = null;
      cleanupPeerConnection();
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track) => track.stop());
        localStreamRef.current = null;
      }
      callStateRef.current = "idle";
    };
    // Mount once per appointment token; handlers use refs for call state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenId]);

  // While waiting for the doctor to accept, refresh status over REST as a
  // fallback for environments where sockets cannot connect (e.g. serverless).
  useEffect(() => {
    if (isActive || ["completed", "cancelled", "rejected"].includes(status)) {
      return undefined;
    }
    const headers = authToken
      ? { Authorization: `Bearer ${authToken}` }
      : undefined;
    const timer = setInterval(async () => {
      try {
        const response = await api.get(`/opd/get/${tokenId}`, { headers });
        const nextStatus = response.data?.token?.status;
        if (nextStatus) {
          setStatus(nextStatus);
          if (ACTIVE_STATUSES.includes(nextStatus)) {
            setNotice(
              "Appointment accepted — you can now chat and start a video call."
            );
            clearInterval(timer);
          }
        }
      } catch {
        /* keep polling quietly */
      }
    }, 4000);
    return () => clearInterval(timer);
  }, [isActive, status, tokenId, authToken]);

  // ---- HTTP polling transport (serverless hosts) ------------------------
  // Socket.IO sessions cannot survive on Vercel-style serverless functions,
  // so after `enableRestFallback()` the room keeps working through REST:
  // chat messages are re-fetched and WebRTC offer/answer/ICE live in the
  // CallSession document on the server.
  useEffect(() => {
    if (!restMode || !tokenId) return undefined;

    let stopped = false;
    let callBusy = false;

    const pollMessages = async () => {
      try {
        const response = await api.get(`/opd/${tokenId}/messages`, {
          headers: authHeadersRef.current,
        });
        if (stopped) return;
        appendMessages(response.data?.messages || []);
        if (response.data?.status) setStatus(response.data.status);
      } catch {
        /* keep polling quietly */
      }
    };

    const pollCall = async () => {
      if (callBusy) return;
      callBusy = true;
      try {
        const response = await api.get(`/opd/${tokenId}/call`, {
          headers: authHeadersRef.current,
        });
        if (stopped) return;
        const call = response.data?.call;

        if (!call) {
          // While the caller is sending its offer the document may not exist
          // yet; poll again shortly instead of declaring the call dead.
          if (callStateRef.current === "calling") return;
          // No active call document: end any local call still in progress.
          if (callStateRef.current !== "idle") {
            resetCallState("Call ended.");
          }
          return;
        }

        // Apply ICE candidates produced by the other side.
        for (const entry of call.candidates || []) {
          if (!entry?.candidate || entry.role === role) continue;
          const key = `${entry.role}:${
            entry.candidate.candidate || JSON.stringify(entry.candidate)
          }`;
          if (seenIceRef.current.has(key)) continue;
          seenIceRef.current.add(key);
          await applyRemoteCandidate(entry.candidate);
        }

        if (call.status === "ended" || call.status === "declined") {
          if (callStateRef.current !== "idle") {
            resetCallState(
              call.status === "declined" ? "Call declined." : "Call ended."
            );
          }
          return;
        }

        const isIncoming = String(call.callerId) !== myUserId;

        if (isIncoming && call.status === "ringing" && call.offer) {
          if (callStateRef.current === "idle") {
            incomingOfferRef.current = call.offer;
            updateCallState("incoming");
            setNotice("Incoming video call…");
            startRingtone();
            showCallNotification({
              title: "Incoming video call",
              body: `${otherName} is calling you. Open the consultation to accept.`,
            });
          } else if (
            callStateRef.current === "incoming" &&
            !incomingOfferRef.current
          ) {
            incomingOfferRef.current = call.offer;
          }
        }

        if (!isIncoming && call.status === "answered" && call.answer) {
          const pc = peerConnectionRef.current;
          // Apply the answer exactly once per call; re-applying it on every
          // poll throws InvalidStateError and can tear down a live call.
          if (
            pc &&
            call.answer.sdp &&
            !answerAppliedRef.current &&
            pc.signalingState === "have-local-offer"
          ) {
            answerAppliedRef.current = true;
            try {
              await pc.setRemoteDescription(
                new RTCSessionDescription(call.answer)
              );
              await flushPendingIce();
              updateCallState("connecting");
            } catch (answerError) {
              answerAppliedRef.current = false;
              console.warn("Failed to apply polled call answer:", answerError);
            }
          }
        }
      } catch {
        /* keep polling quietly */
      } finally {
        callBusy = false;
      }
    };

    pollCall();
    const timer = setInterval(() => {
      pollCall();
      pollMessages();
    }, 2000);

    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restMode, tokenId, myUserId, role, otherName]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    if (callState === "idle") return undefined;
    const timer = setInterval(
      () => setCallDuration((prev) => prev + 1),
      1000
    );
    return () => clearInterval(timer);
  }, [callState]);

  // ---- chat --------------------------------------------------------------

  const sendMessage = (event) => {
    event.preventDefault();
    const text = chatInput.trim();
    if (!text) return;
    if (!isActive) {
      setNotice("Consultation unlocks after the doctor accepts the appointment.");
      return;
    }
    setError("");
    setChatInput("");
    if (useRestTransport()) {
      api
        .post(
          `/opd/${tokenId}/messages`,
          { message: text },
          { headers: authHeadersRef.current }
        )
        .then((response) => {
          if (response.data?.message) appendMessages([response.data.message]);
        })
        .catch((sendError) => {
          setError(
            sendError.response?.data?.message ||
            "Message could not be sent. Please retry."
          );
        });
      return;
    }
    socketRef.current?.emit("send_message", {
      tokenId,
      message: text,
      sender: role,
    });
  };

  const handleBack = () => {
    endCall(false);
    (onBack || onClose)?.();
  };

  const inCall = ["calling", "incoming", "connecting", "connected"].includes(callState);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-xl font-black text-slate-900">
            Consultation with{" "}
            {role === "patient" && !/^dr\.?\s/i.test(otherName)
              ? `Dr. ${otherName}`
              : otherName}
          </h3>
          <p className="text-sm text-slate-500">
            Token #{appointmentToken?.tokenNumber ?? "-"}
            {otherMeta ? ` · ${otherMeta}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`rounded-full px-3 py-1 text-xs font-black uppercase tracking-wide ${isActive
                ? "bg-emerald-50 text-emerald-600"
                : status === "rejected" || status === "cancelled"
                  ? "bg-red-50 text-red-600"
                  : "bg-amber-50 text-amber-600"
              }`}
          >
            {formatStatus(status)}
          </span>
          <span
            className={`rounded-full px-3 py-1 text-xs font-bold ${socketConnected ? "bg-blue-50 text-blue-600" : "bg-slate-100 text-slate-500"
              }`}
          >
            {socketConnected ? "● Live" : "Connecting…"}
          </span>
          <button
            type="button"
            onClick={handleBack}
            className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50"
          >
            ← Back
          </button>
        </div>
      </div>

      {notice && (
        <div className="rounded-xl bg-blue-50 px-4 py-3 text-sm font-semibold text-blue-700">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-xl bg-red-50 px-4 py-3 text-sm font-semibold text-red-600">
          {error}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[1.35fr_1fr]">
        {/* Video panel */}
        <section className="overflow-hidden rounded-2xl bg-slate-950 text-white">
          <div className="relative aspect-video w-full bg-slate-900">
            <video
              ref={remoteVideoRef}
              autoPlay
              playsInline
              className={`h-full w-full object-cover ${remoteActive ? "block" : "hidden"
                }`}
            />
            {!remoteActive && (
              <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
                <div className="flex h-20 w-20 items-center justify-center rounded-full bg-white/10 text-4xl">
                  {role === "doctor" ? "🧑" : "🩺"}
                </div>
                <p className="font-black">
                  {isActive
                    ? `${otherName} is not on video yet`
                    : "Waiting for the doctor to accept"}
                </p>
                <p className="max-w-sm text-sm text-slate-300">
                  {isActive
                    ? "Start a video call below — the other side will get an incoming-call prompt. Chat on the right works right away."
                    : "Chat and video unlock the moment the doctor accepts this appointment."}
                </p>
                {inCall && (
                  <p className="rounded-full bg-white/10 px-3 py-1 text-xs font-bold">
                    {callState === "calling"
                      ? "Ringing…"
                      : callState === "incoming"
                        ? "Incoming call…"
                        : callState === "connected"
                          ? "Connected"
                          : "Connecting…"}
                  </p>
                )}
              </div>
            )}

            {callState === "incoming" && (
              <div className="absolute inset-x-3 bottom-3 z-20 flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-slate-900/90 p-3 backdrop-blur">
                <p className="text-sm font-bold">📞 Incoming video call from {otherName}</p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={declineCall}
                    className="rounded-xl bg-red-600 px-4 py-2 text-sm font-bold text-white hover:bg-red-700"
                  >
                    Decline
                  </button>
                  <button
                    type="button"
                    onClick={acceptCall}
                    className="rounded-xl bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-700"
                  >
                    Accept Video
                  </button>
                </div>
              </div>
            )}

            {/* Local preview (hidden while an incoming call is waiting so it
                never covers the Accept/Decline buttons). */}
            {callState !== "incoming" && (
              <div className="absolute bottom-3 right-3 w-36 overflow-hidden rounded-xl border-2 border-white/40 bg-slate-800 sm:w-44">
                <video
                  ref={localVideoRef}
                  autoPlay
                  muted
                  playsInline
                  className={`aspect-[4/3] w-full object-cover ${hasLocalStream && !isVideoOff ? "block" : "hidden"
                    }`}
                />
                {(!hasLocalStream || isVideoOff) && (
                  <div className="flex aspect-[4/3] items-center justify-center text-xs font-bold text-slate-300">
                    {hasLocalStream ? "Camera off (you)" : "Your preview"}
                  </div>
                )}
              </div>
            )}

            {inCall && (
              <div className="absolute left-3 top-3 rounded-full bg-black/60 px-3 py-1 font-mono text-xs font-bold">
                ● {formatDuration(callDuration)}
              </div>
            )}
          </div>

          {/* Call controls */}
          <div className="flex flex-wrap items-center gap-2 p-3">
            {!inCall && (
              <button
                type="button"
                onClick={startCall}
                disabled={!isActive}
                className="rounded-xl bg-blue-600 px-5 py-2.5 text-sm font-black text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                📹 Start Video Call
              </button>
            )}
            {inCall && callState !== "incoming" && (
              <button
                type="button"
                onClick={() => endCall(true)}
                className="rounded-xl bg-red-600 px-5 py-2.5 text-sm font-black text-white hover:bg-red-700"
              >
                📞 End Call
              </button>
            )}
            <button
              type="button"
              onClick={toggleMute}
              className={`rounded-xl px-4 py-2.5 text-sm font-bold ${isMuted ? "bg-red-500 text-white" : "bg-white/10 hover:bg-white/20"
                }`}
            >
              {isMuted ? "🔇 Unmute" : "🎙️ Mute"}
            </button>
            <button
              type="button"
              onClick={toggleVideo}
              className={`rounded-xl px-4 py-2.5 text-sm font-bold ${isVideoOff ? "bg-red-500 text-white" : "bg-white/10 hover:bg-white/20"
                }`}
            >
              {isVideoOff ? "📷 Camera On" : "📹 Camera Off"}
            </button>
            {!hasLocalStream && (
              <span className="text-xs text-slate-400">
                Camera/mic turn on when you start or accept a call.
              </span>
            )}
          </div>
        </section>

        {/* Chat panel */}
        <section className="flex h-[520px] flex-col rounded-2xl border border-slate-200 bg-white lg:h-auto">
          <div className="border-b border-slate-100 px-4 py-3">
            <h4 className="font-black text-slate-800">Live Chat</h4>
            <p className="text-xs text-slate-500">
              {isActive
                ? "Messages are saved and visible to both sides."
                : "Available after the doctor accepts the appointment."}
            </p>
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-4">
            {messages.length === 0 ? (
              <div className="grid h-full min-h-40 place-items-center text-center text-sm text-slate-400">
                No messages yet. Say hello 👋
              </div>
            ) : (
              messages.map((item, index) => {
                const mine = item.senderRole === role;
                return (
                  <div
                    key={item._id || `${item.createdAt}-${index}`}
                    className={`flex flex-col ${mine ? "items-end" : "items-start"}`}
                  >
                    <div
                      className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${mine
                          ? "rounded-br-md bg-blue-600 text-white"
                          : "rounded-bl-md bg-slate-100 text-slate-800"
                        }`}
                    >
                      {item.message}
                    </div>
                    <span className="mt-1 px-1 text-[10px] font-semibold text-slate-400">
                      {mine ? "You" : otherName} · {formatTime(item.createdAt)}
                    </span>
                  </div>
                );
              })
            )}
            <div ref={messagesEndRef} />
          </div>

          <form onSubmit={sendMessage} className="flex gap-2 border-t border-slate-100 p-3">
            <input
              value={chatInput}
              onChange={(event) => setChatInput(event.target.value)}
              disabled={!isActive}
              maxLength={2000}
              placeholder={
                isActive
                  ? "Type a message…"
                  : "Waiting for doctor to accept…"
              }
              className="min-w-0 flex-1 rounded-xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-blue-500 disabled:bg-slate-50"
            />
            <button
              type="submit"
              disabled={!isActive || !chatInput.trim()}
              className="rounded-xl bg-blue-600 px-5 text-sm font-black text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Send
            </button>
          </form>
        </section>
      </div>
    </div>
  );
}
