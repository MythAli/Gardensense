/* Picks the time a reading or capture should be recorded under. The ESP32's own "ts" is preferred, but
    it can be null if its clock never synced, so the Pi's receive time is the fallback. */

// Turns a value into a Date, or null if it is empty or unreadable
// ASSUMPTION: a number is epoch SECONDS, a string is an ISO date
const toDate = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const resolveTimestamp = (ts, fallbackTs) => {
  return toDate(ts) || toDate(fallbackTs) || new Date();
};

module.exports = resolveTimestamp;
module.exports.toDate = toDate; // For callers that need to know whether a value was readable
