const crypto = require("node:crypto");
const HOUR = 3600000;
const MINUTE = 60000;

// These collections are server-only under the existing default-deny rules.
function limiter(db, ip, limit) {
  const key = crypto.createHmac("sha256", process.env.GMAIL_TOKEN_ENCRYPTION_KEY).update(ip).digest("hex");
  const ref = db.collection("_sendLimits").doc(key);
  function read(snapshot) {
    const data = snapshot.data() || {};
    const now = Date.now();
    return {
      attempts: (data.attempts || []).filter(t => now - t < MINUTE),
      accepted: (data.accepted || []).filter(t => now - t < HOUR),
      reservations: (data.reservations || []).filter(r => r.until > now)
    };
  }
  async function attempt() {
    return db.runTransaction(async tx => {
      const state = read(await tx.get(ref));
      if (state.attempts.length >= Math.max(20, limit)) return state.attempts[0] + MINUTE;
      state.attempts.push(Date.now());
      tx.set(ref, state);
      return 0;
    });
  }
  async function reserve(application) {
    const lock = application.collection("_delivery").doc("lease");
    const id = crypto.randomUUID();
    return db.runTransaction(async tx => {
      const state = read(await tx.get(ref));
      if (state.accepted.length + state.reservations.length >= limit) {
        return { retry: state.accepted.length >= limit ? state.accepted[0] + HOUR : Date.now() + 5000 };
      }
      if ((await tx.get(application)).exists || (await tx.get(lock)).data()?.until > Date.now()) {
        return { duplicate: true };
      }
      // Longer than the function timeout. A crashed worker cannot hold a slot indefinitely.
      const lease = { id, until: Date.now() + 120000 };
      state.reservations.push(lease);
      tx.set(ref, state);
      tx.set(lock, lease);
      return { finish: async record => db.runTransaction(async write => {
        const current = read(await write.get(ref));
        if ((await write.get(lock)).data()?.id !== id) throw Error("Delivery lease expired");
        current.reservations = current.reservations.filter(r => r.id !== id);
        if (record) {
          current.accepted.push(Date.now());
          write.create(application, record);
        }
        write.set(ref, current);
        write.delete(lock);
      }) };
    });
  }
  return { attempt, reserve };
}
module.exports = limiter;
