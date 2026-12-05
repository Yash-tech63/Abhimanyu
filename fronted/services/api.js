import axios from "axios";


const configuredApiUrl = (import.meta.env.VITE_API_URL || "").trim();

// VITE_API_URL wins (Docker/nginx uses "/api" so the browser talks to the
// same origin). Otherwise keep the existing dev/prod defaults.
export const API_URL = configuredApiUrl
    ? configuredApiUrl.replace(/\/+$/, "")
    : import.meta.env.PROD
        ? "https://abhimanyu-cn5i.vercel.app/api"
        : "http://localhost:5000/api";

// Socket.IO connects to the server origin (no /api suffix). For a relative
// API URL the correct origin is the current page, so export undefined —
// io(undefined) then connects to window.location.
export const SERVER_URL = API_URL.startsWith("/")
    ? undefined
    : API_URL.replace(/\/api\/?$/, "");


/** Resolve the JWT for a given role from whichever keys login stored. */
export const getAuthToken = (role) => {
    if (role === "doctor") {
        return (
            localStorage.getItem("doctorToken") ||
            localStorage.getItem("doctor_token") ||
            localStorage.getItem("token")
        );
    }
    return (
        localStorage.getItem("token") ||
        localStorage.getItem("authToken") ||
        localStorage.getItem("doctorToken") ||
        localStorage.getItem("doctor_token")
    );
};




const api = axios.create({
    baseURL: API_URL,
    withCredentials: true,
});

api.interceptors.request.use(
    (config) => {

        // Doctor token first
        const token =
            localStorage.getItem("doctorToken") ||
            localStorage.getItem("doctor_token") ||
            localStorage.getItem("token");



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

export default api;