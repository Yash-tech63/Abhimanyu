require("dotenv").config();
const mongoose = require("mongoose");

(async () => {
    await mongoose.connect(process.env.MONGO_URI);
    const tokens = mongoose.connection.collection("opdtokens");
    const calls = mongoose.connection.collection("callsessions");
    const tokenId = new mongoose.Types.ObjectId("6b142a571e8619ae6093e4d9");
    await tokens.updateOne(
        { _id: tokenId },
        { $set: { appointmentDate: "2026-12-13", status: "in-consultation" } }
    );
    const removed = await calls.deleteMany({ tokenId });
    console.log("token date set to 2026-12-13; cleared call sessions:", removed.deletedCount);
    await mongoose.disconnect();
})().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
