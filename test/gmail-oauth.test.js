const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const { jobs } = require("../data/jobs");
const { google } = require("googleapis");

test("OAuth consent, scope verification, refreshed personal and shared senders", async t => {
  const saved = process.env;
  process.env = {
    APP_ORIGIN: "http://localhost:3003",
    GOOGLE_OAUTH_REDIRECT_URI: "http://localhost:3003/api/gmail/callback",
    GOOGLE_OAUTH_CLIENT_ID: "mock-client", GOOGLE_OAUTH_CLIENT_SECRET: "mock-secret",
    GMAIL_TOKEN_ENCRYPTION_KEY: "test-only", GMAIL_AUTHORIZED_REFRESH_TOKEN: "shared",
    FIREBASE_PROJECT_ID: "test", FIREBASE_SERVICE_ACCOUNT_JSON: "{}",
    GMAIL_DEMO_RECIPIENT: "company@example.invalid"
  };
  t.after(() => { process.env = saved; });
  const scope = "https://www.googleapis.com/auth/gmail.send";
  let grant = { access_token: "old-access", refresh_token: "old", scope };
  let refreshedScope = scope, infoScopes = [scope], infoCalls = 0;
  const deliveries = [];
  let rejectSend = false;
  class OAuth2 extends google.auth.OAuth2 {
    constructor(...args) {
      super(...args);
      // Keep real URL construction, refresh and token-info parsing. No network.
      this.transporter.request = async options => {
        if (String(options.url).includes("tokeninfo")) {
          infoCalls++;
          return { data: { scope: infoScopes.join(" "), expires_in: 3600 } };
        }
        const params = new URLSearchParams(options.data);
        if (params.get("grant_type") === "authorization_code") return { data: { ...grant } };
        assert.equal(params.get("grant_type"), "refresh_token");
        return { data: {
          access_token: "fresh-" + params.get("refresh_token"),
          scope: refreshedScope, expires_in: 3600
        } };
      };
    }
  }
  const ref = {
    collection: () => ref, doc: () => ref,
    get: async () => ({ exists: false }), create: async () => {}
  };
  const mocks = {
    "firebase-admin/app": { getApps: () => [], initializeApp: () => ({}), cert: () => ({}) },
    "firebase-admin/auth": { getAuth: () => ({ verifyIdToken: async uid => ({ uid }) }) },
    "firebase-admin/firestore": { getFirestore: () => ref },
    googleapis: { google: {
      auth: { OAuth2 },
      gmail: ({ auth }) => ({ users: { messages: {
        send: async ({ userId, requestBody }) => {
          if (rejectSend) throw new Error("Request had insufficient authentication scopes.");
          assert.equal(userId, "me");
          const mime = Buffer.from(requestBody.raw, "base64url").toString();
          assert.match(mime, /Content-Type: application\/pdf/);
          assert.match(mime, /^Reply-To: test@example.invalid/m);
          assert.doesNotMatch(mime, /^From:/m);
          deliveries.push(auth.credentials.access_token);
          return { data: { id: "mock-id" } };
        }
      } } })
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
  const handler = require("../api/gmail");
  function request(path, cookie = "", source, uid = "candidate") {
    const payload = {
      gmailSource: source, jobId: jobs.find(j => j.status === "Open").id,
      name: "Test", email: "test@example.invalid", pdfBase64: Buffer.from("%PDF-demo").toString("base64")
    };
    const req = Object.assign(Readable.from(source ? [JSON.stringify(payload)] : []), {
      method: source ? "POST" : "GET", url: "/api/gmail/" + path,
      headers: { host: "localhost:3003", authorization: "Bearer " + uid, cookie },
      socket: { remoteAddress: "127.0.0.1" }
    });
    return new Promise((resolve, reject) => {
      const headers = {};
      handler(req, {
        setHeader(k, v) { headers[k] = v; },
        writeHead(status, extra) { this.statusCode = status; Object.assign(headers, extra); },
        end(body) { resolve({ status: this.statusCode, headers, ...JSON.parse(body || "{}") }); }
      }).catch(reject);
    });
  }
  async function connect(previous = "") {
    const start = await request("auth-url", previous);
    const url = new URL(start.authorizationUrl);
    const p = url.searchParams;
    assert.equal(url.hostname, "accounts.google.com");
    assert.equal(p.get("scope"), scope);
    assert.equal(p.get("access_type"), "offline");
    assert.equal(p.get("prompt"), "consent");
    assert.equal(p.get("redirect_uri"), process.env.GOOGLE_OAUTH_REDIRECT_URI);
    const stateCookie = start.headers["Set-Cookie"].split(";")[0];
    const callback = "callback?code=mock&state=" + encodeURIComponent(p.get("state"));
    return (await request(callback, [previous, stateCookie].filter(Boolean).join("; "))).headers;
  }
  const first = await connect();
  assert.equal(first.Location, "/?gmail=connected");
  const oldCookie = first["Set-Cookie"][0].split(";")[0];
  grant = { access_token: "new-access", refresh_token: "new", scope };
  const second = await connect(oldCookie);
  const cookie = second["Set-Cookie"][0].split(";")[0];
  assert.notEqual(oldCookie, cookie);
  assert.equal(cookie.split("=")[0], oldCookie.split("=")[0]);
  assert.equal((await request("status", cookie)).personalGmailConnected, true);
  assert.equal((await request("status", cookie, null, "other")).personalGmailConnected, false);
  assert.equal((await request("send", cookie, "personal", "other")).status, 403);
  assert.equal((await request("send", cookie, "personal")).status, 200);
  assert.equal((await request("send", cookie, "authorized")).status, 200);
  assert.deepEqual(deliveries, ["fresh-new", "fresh-shared"]);

  refreshedScope = "unrelated";
  assert.equal((await request("status", cookie)).personalGmailConnected, false);
  assert.equal((await request("send", cookie, "personal")).code, "MISSING_SEND_SCOPE");
  refreshedScope = undefined;
  assert.equal((await request("status", cookie)).personalGmailConnected, true);
  assert.equal(infoCalls, 1);
  infoScopes = [];
  assert.equal((await request("status", cookie)).personalGmailConnected, false);
  refreshedScope = scope;
  rejectSend = true;
  const rejected = await request("send", cookie, "personal");
  assert.equal(rejected.code, "MISSING_SEND_SCOPE");
  assert.match(rejected.headers["Set-Cookie"], /Max-Age=0/);
  grant.scope = "unrelated";
  assert.equal((await connect(cookie)).Location, "/?gmail_error=missing_scope");
  delete grant.scope;
  assert.equal((await connect(cookie)).Location, "/?gmail_error=missing_scope");
  infoScopes = [scope];
  assert.equal((await connect()).Location, "/?gmail=connected");
  delete grant.refresh_token;
  assert.equal((await connect(cookie)).Location, "/?gmail_error=failed");
  assert.equal(deliveries.length, 2);
});
