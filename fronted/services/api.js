import axios from "axios";

// ------------------------------------------------------------------
// API base URL
//
// VITE_API_BASE is the supported override (absolute URL for a separate API
// host, or "/api" for a same-origin proxy). In production we default to the
// same-origin "/api" so a stale VITE_API_URL in the hosting dashboard can
// never point the app at a deleted deployment again.
// ------------------------------------------------------------------
const configuredApiUrl = (import.meta.env.VITE_API_BASE || "").trim();

export const API_URL = configuredApiUrl
    ? configuredApiUrl.replace(/\/+$/, "")
    : import.meta.env.PROD
        ? "/api"
        : "http://localhost:5000/api";

// Socket.IO needs a server that keeps a WebSocket open. When the API is
// same-origin (nginx/Vercel rewrite) that origin can also serve sockets;
// a separate realtime host can be set with VITE_SOCKET_URL.
const configuredSocketUrl = (import.meta.env.VITE_SOCKET_URL || "")
    .trim()
    .replace(/\/+$/, "");

// On localhost the nginx/dev proxy serves /socket.io. On a deployed SPA we
// use the real backend host directly (Vercel cannot host a WebSocket server).
const isLocalHost =
    typeof window !== "undefined" &&
    /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);

const defaultSocketUrl =
    import.meta.env.PROD && !isLocalHost
        ? "https://abhimanyu-vm6l.vercel.app"
        : undefined;

export const SERVER_URL = configuredSocketUrl
    ? configuredSocketUrl
    : API_URL.startsWith("/")
        ? defaultSocketUrl
        : API_URL.replace(/\/api\/?$/, "");


const readFirstToken = (keys) => {
    for (const key of keys) {
        const value = localStorage.getItem(key);
        if (value) return value;
    }
    return "";
};

/** Patient session token. NEVER falls back to a doctor token. */
export const getPatientToken = () =>
    readFirstToken(["token", "authToken", "accessToken", "jwtToken"]);

/** Doctor portal token. */
export const getDoctorToken = () =>
    readFirstToken(["doctorToken", "doctor_token"]);

/**
 * Resolve the JWT for a given role.
 *
 * The two sessions are kept strictly separate: a stale doctor token used to
 * win over the patient token for every request, which made a logged-in
 * patient hit /auth/profile with a doctor JWT (404) and then
 * /opd/patient/:id with the wrong identity (403) — showing
 * "0 appointments" and hiding chat/video + call notifications.
 */
export const getAuthToken = (role) =>
    role === "doctor" ? getDoctorToken() : getPatientToken();




export const SOCKET_OPTIONS = {
    // Polling first is more reliable on hosts that cannot upgrade to
    // WebSockets (Vercel); socket.io still upgrades when possible.
    transports: ["polling", "websocket"],
    withCredentials: true,
    reconnection: true,
    reconnectionAttempts: 5,
    reconnectionDelay: 2000,
    reconnectionDelayMax: 10000,
    timeout: 15000,
};

const api = axios.create({
    baseURL: API_URL,
    withCredentials: true,
    timeout: 20000,
});

api.interceptors.request.use(
    (config) => {

        // Only the patient token may be sent implicitly. Doctor-portal
        // requests use `doctorApi` below, so a leftover doctor token can
        // never hijack a patient request.
        const token = getPatientToken();



        // An explicitly-set Authorization header (e.g. the correct
        // patient/doctor token for a shared consultation) wins over
        // the stored-token fallback below.
        if (token && !config.headers.Authorization) {
            config.headers.Authorization = `Bearer ${token}`;
        }

        // FormData ke liye browser khud Content-Type set karega
        if (config.data instanceof FormData) {
            delete config.headers["Content-Type"];
        } else {
            config.headers["Content-Type"] = "application/json";
        }

        return config;
    },

    (error) => {
        return Promise.reject(error);
    }
);

api.interceptors.response.use(
    (response) => response,
    (error) => {
        if (error.code === "ECONNABORTED" && !error.message) {
            error.message = "Request timed out. Please try again.";
        }
        return Promise.reject(error);
    }
);

// Doctor-portal client: always authenticates with the doctor token, so the
// doctor and patient sessions can coexist in one browser without clashing.
export const doctorApi = axios.create({
    baseURL: API_URL,
    withCredentials: true,
    timeout: 20000,
});

doctorApi.interceptors.request.use(
    (config) => {
        const token = getDoctorToken();
        if (token && !config.headers.Authorization) {
            config.headers.Authorization = `Bearer ${token}`;
        }

        if (config.data instanceof FormData) {
            delete config.headers["Content-Type"];
        } else {
            config.headers["Content-Type"] = "application/json";
        }

        return config;
    },
    (error) => Promise.reject(error)
);

doctorApi.interceptors.response.use(
    (response) => response,
    (error) => {
        if (error.code === "ECONNABORTED" && !error.message) {
            error.message = "Request timed out. Please try again.";
        }
        return Promise.reject(error);
    }
);

export default api;