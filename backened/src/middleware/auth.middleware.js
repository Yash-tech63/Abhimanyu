const jwt = require("jsonwebtoken");

const getJwtSecret = () =>
    process.env.JWT_SECRET || "your_fallback_secret_key_32_chars_long";

const verifyToken = (req, res, next) => {
    const authorization = req.headers.authorization || "";
    const [scheme, token] = authorization.split(" ");

    if (scheme !== "Bearer" || !token) {
        return res.status(401).json({
            success: false,
            message: "Authentication token is required"
        });
    }

    try {
        req.user = jwt.verify(token, getJwtSecret());
        return next();
    } catch {
        return res.status(401).json({
            success: false,
            message: "Invalid or expired token"
        });
    }
};

module.exports = { verifyToken };
