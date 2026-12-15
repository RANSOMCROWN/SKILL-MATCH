const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const { jobs } = require("../data/jobs");

test("separate request bursts, accepted Gmail sends and provider limits", async t => {
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => now);
  const originalEnv = process.env;
  process.env = {
    SKILLMATCH_LIMIT_DIAGNOSTICS: "1",
    FIREBASE_PROJECT_ID: "test",
    FIREBASE_SERVICE_ACCOUNT_JSON: "{}",
    GOOGLE_OAUTH_CLIENT_ID: "fake",
    GOOGLE_OAUTH_CLIENT_SECRET: "fake",
    GMAIL_AUTHORIZED_REFRESH_TOKEN: "fake",
    GMAIL_DEMO_RECIPIENT: "demo@example.invalid",
    GMAIL_SEND_LIMIT_PER_HOUR: "5"
  };
  t.after(() => { process.env = originalEnv; });

  let accepted = 0;
  const users = {
    messages: { send: async () => ({ data: { id: String(++accepted) } }) }
  };
  const ref = {
    collection: () => ref, doc: () => ref,
    get: async () => ({ exists: false }), create: async () => {}
  };
  const mocks = {
    "firebase-admin/app": { getApps: () => [], initializeApp: () => ({}), cert: () => ({}) },
    "firebase-admin/auth": { getAuth: () => ({ verifyIdToken: async () => ({ uid: "test" }) }) },
    "firebase-admin/firestore": { getFirestore: () => ref },
    googleapis: { google: {
      auth: { OAuth2: class {
        setCredentials(credentials) { this.credentials = credentials; }
        async getAccessToken() {
          this.credentials.access_token = "mock";
          this.credentials.scope = "https://www.googleapis.com/auth/gmail.send";
        }
      } },
      gmail: () => ({ users })
    } }
  };
  for (const [name, exports] of Object.entries(mocks)) {
    const id = require.resolve(name);
    const previous = require.cache[id];
    require.cache[id] = { exports, loaded: true };
    t.after(() => {
      if (previous) require.cache[id] = previous;
      else delete require.cache[id];
    });
  }
  const events = [];
  t.mock.method(console, "info", (label, event, data) => {
    assert.equal(label, "[SkillMatch limit]");
    assert.deepEqual(Object.keys(data).sort(), [
      "accepted", "attempts", "nextAttemptExpiry", "nextSendExpiry", "pending"
    ]);
    events.push({ event, ...data });
  });
  const handler = require("../api/gmail");
  const open = jobs.filter(job => job.status === "Open");
  function send(job = open[0], authenticated = true) {
    const payload = {
      jobId: job.id, name: "Test", email: "test@example.invalid",
      gmailSource: "authorized", pdfBase64: Buffer.from("%PDF-test").toString("base64")
    };
    const req = Object.assign(Readable.from([JSON.stringify(payload)]), {
      method: "POST", url: "/api/gmail/send", socket: { remoteAddress: "127.0.0.1" },
      headers: { authorization: authenticated ? "Bearer mock" : "" }
    });
    return new Promise((resolve, reject) => {
      const headers = {};
      handler(req, {
        setHeader(key, value) { headers[key] = value; },
        end(body) { resolve({ status: this.statusCode, headers, ...JSON.parse(body) }); }
      }).catch(reject);
    });
  }

  for (let i = 0; i < 5; i++) assert.equal((await send(open[0], false)).status, 401);
  assert.deepEqual(events.at(-1), {
    event: "attempt", attempts: 5, accepted: 0, pending: 0,
    nextAttemptExpiry: "2026-01-01T00:01:00.000Z", nextSendExpiry: null
  });
  assert.equal((await send(jobs.find(job => job.status === "Closed"))).status, 409);
  const deliver = users.messages.send;
  users.messages.send = async () => { throw Object.assign(new Error(), { response: { status: 429 } }); };
  assert.equal((await send()).code, "GMAIL_API_LIMIT");
  users.messages.send = deliver;
  assert.equal((await send()).status, 200);
  ref.create = async () => { throw new Error("History unavailable"); };
  assert.equal((await send(open[1])).status, 502);
  ref.create = async () => {};
  const results = await Promise.all(open.slice(2, 6).map(job => send(job)));
  assert.equal(results.filter(r => r.status === 200).length, 3);
  assert.equal(results.filter(r => r.code === "LOCAL_SEND_LIMIT").length, 1);
  assert.equal(accepted, 5);
  assert.equal((await send()).headers["Retry-After"], "3600");
  assert.equal(events.at(-1).nextSendExpiry, "2026-01-01T01:00:00.000Z");
  assert.equal(events.at(-1).accepted, 5);
  const beforeExpiry = events.length;
  now += 15 * 60000;
  assert.equal((await send()).headers["Retry-After"], "2700");
  assert.equal(events.length, beforeExpiry);
  now += 45 * 60000 - 1;
  assert.equal((await send()).headers["Retry-After"], "1");
  now += 1;
  assert.equal((await send()).status, 200);
  assert.equal(events.length, beforeExpiry);
  now += 60000;
  assert.equal((await send(open[0], false)).status, 401);
  for (let i = 0; i < 19; i++) assert.equal((await send(open[0], false)).status, 401);
  assert.equal((await send()).code, "REQUEST_LIMIT");
  now += 59999;
  assert.equal((await send()).headers["Retry-After"], "1");
  now += 1;
  assert.equal((await send()).status, 200);
});
