const express = require("express");

const router =
    express.Router();

const {
    uploadReport,
    getMyReports,
    deleteReport,
} = require(
    "../controllers/reportController"
);

const upload =
    require(
        "../middleware/report.upload"
    );

const {
    verifyToken,
} = require(
    "../middleware/auth.middleware"
);

const {
    uploadLimiter,
} = require(
    "../middleware/rateLimit"
);


// UPLOAD REPORT

router.post(
    "/upload",

    verifyToken,

    uploadLimiter,

    upload.single(
        "report"
    ),

    uploadReport
);


// GET MY REPORTS

router.get(
    "/my",

    verifyToken,

    getMyReports
);


// DELETE REPORT

router.delete(
    "/:id",

    verifyToken,

    deleteReport
);


module.exports =
    router;