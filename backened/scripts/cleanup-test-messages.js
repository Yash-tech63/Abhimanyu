require("dotenv").config();
const mongoose = require("mongoose");

// Removes chat messages created by automated E2E tests so the real
// consultation history stays clean.
const TEST_TEXTS = [
    "REST fallback test",
    "REST chat from patient",
    "REST reply from doctor",
    "Hello doctor, can you see me?",
    "Yes, video and audio are clear.",
    "Call test: patient message live",
    "Call test: doctor reply live",
    "Doctor-initiated call works",
    "Patient side confirms chat",
];

(async () => {
    await mongoose.connect(process.env.MONGO_URI);
    const tokens = mongoose.connection.collection("opdtokens");
    const calls = mongoose.connection.collection("callsessions");

    const result = await tokens.updateMany(
        {},
        { $pull: { messages: { message: { $in: TEST_TEXTS } } } }
    );
    const removedCalls = await calls.deleteMany({});
    console.log(
        `cleaned messages in ${result.modifiedCount} token(s); removed ${removedCalls.deletedCount} call session(s)`
    );
    await mongoose.disconnect();
})().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
