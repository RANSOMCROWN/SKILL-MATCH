const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { google } = require("googleapis");
const { jobs } = require("../data/jobs");
let adminApp = null;
let adminFirestore = null;

const COOKIE_NAME = "skillmatch_gmail_refresh";
const OAUTH_STATE_COOKIE_NAME = "skillmatch_gmail_oauth_state";
const STATE_TTL_MS = 10 * 60 * 1000;
const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const SCOPE_ERROR = "Gmail send permission (gmail.send) is missing. Reconnect Personal Gmail and allow sending email.";

async function hasSendScope(oauth, credentials) {
  if (!credentials.access_token) return false;
  const scopes = credentials.scope?.trim()
    ? credentials.scope.trim().split(/\s+/)
    : (await oauth.getTokenInfo(credentials.access_token)).scopes;
  return Array.isArray(scopes) && scopes.includes(SEND_SCOPE);
}

// Each request gets a fresh client. Only the encrypted refresh credential persists.
async function verifySender(oauth) {
  await oauth.getAccessToken();
  return hasSendScope(oauth, oauth.credentials);
}

function missingScope(error) {
  const detail = error.response?.data?.error;
  return detail?.errors?.some(item => item.reason === "insufficientPermissions") ||
    detail?.details?.some(item => item.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT") ||
    /insufficient authentication scopes/i.test(error.message);
}

// Never log request URLs, tokens, user identifiers or provider error objects.
function oauthLog(stage, result, error) {
  if (process.env.VERCEL || process.env.NODE_ENV === "production" || process.env.SKILLMATCH_OAUTH_DIAGNOSTICS !== "1") return;
  const code = error?.response?.data?.error || error?.code;
  const known = ["invalid_grant", "invalid_client", "redirect_uri_mismatch",
    "access_denied", "invalid_scope", "invalid_request", "unauthorized_client",
    "ENOTFOUND", "ECONNRESET", "ETIMEDOUT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "SELF_SIGNED_CERT_IN_CHAIN",
    "auth/id-token-expired", "auth/argument-error"];
  console.info("[Gmail OAuth]", stage, result, known.includes(code) ? code : "");
}
const readPayload = require("../lib/payload");
const persistentLimiter = require("../lib/limits");
const sendLimit = new Map();
const configuredLimit = Number(process.env.GMAIL_SEND_LIMIT_PER_HOUR);
const SEND_LIMIT_PER_HOUR = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 5;
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
// Opt-in local diagnostics expire automatically, even if the server stays up.
const diagnosticEnd = !process.env.VERCEL && process.env.SKILLMATCH_LIMIT_DIAGNOSTICS === "1"
  ? Date.now() + 15 * MINUTE : 0;
const diagnosticVersion = diagnosticEnd
  ? crypto.createHash("sha256").update(fs.readFileSync(__filename)).digest("hex") : null;

function getAdminFirestore() {
  if (adminFirestore) return adminFirestore;
  let credential;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    const credentialPath = path.resolve(process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
    if (!fs.existsSync(credentialPath)) throw new Error("Firebase Admin service account file was not found");
    try {
      credential = JSON.parse(fs.readFileSync(credentialPath, "utf8"));
    } catch {
      throw new Error("Firebase Admin service account JSON is invalid");
    }
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      credential = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } catch {
      throw new Error("Firebase Admin service account JSON is invalid");
    }
  } else {
    throw new Error("Firebase Admin service account is not configured");
  }

  const { initializeApp, getApps, cert } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  if (!adminApp) {
    const existingApp = getApps().find(app => app.name === "[DEFAULT]");
    adminApp = existingApp || initializeApp({
      credential: cert({
        projectId: credential.project_id,
        clientEmail: credential.client_email,
        privateKey: String(credential.private_key || "").replace(/\\n/g, "\n")
      }),
      projectId: credential.project_id
    });
  }
  adminFirestore = getFirestore(adminApp);
  return adminFirestore;
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  res.setHeader("Cache-Control", "private, no-store");
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", process.env.APP_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  Object.entries(extraHeaders).forEach(([name, value]) => res.setHeader(name, value));
  res.end(JSON.stringify(body));
}

function getBaseUrl(req) {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto = forwardedProto ? String(forwardedProto).split(",")[0] : "http";
  return `${proto}://${req.headers.host}`;
}

function parseCookies(req) {
  const cookies = {};
  for (const pair of String(req.headers.cookie || "").split(";")) {
    const [name, ...rest] = pair.trim().split("=");
    if (name) cookies[name] = decodeURIComponent(rest.join("="));
  }
  return cookies;
}

function encryptionKey() {
  const secret = process.env.GMAIL_TOKEN_ENCRYPTION_KEY;
  if (!secret) throw new Error("GMAIL_TOKEN_ENCRYPTION_KEY is not configured");
  return crypto.createHash("sha256").update(secret).digest();
}

function encryptRefreshSession(uid, token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const plaintext = JSON.stringify({ uid: String(uid), refreshToken: token });
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [
    iv.toString("base64url"),
    encrypted.toString("base64url"),
    cipher.getAuthTag().toString("base64url")
  ].join(".");
}

function decryptRefreshSession(value) {
  const [ivPart, encryptedPart, tagPart] = String(value).split(".");
  if (!ivPart || !encryptedPart || !tagPart) throw new Error("Invalid Gmail session");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(ivPart, "base64url")
  );
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encryptedPart, "base64url")),
    decipher.final()
  ]).toString("utf8");
  const session = JSON.parse(plaintext);
  if (!session.uid || !session.refreshToken) throw new Error("Invalid Gmail session");
  return session;
}

function oauthClient(req) {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI ||
    `${getBaseUrl(req)}/api/gmail/callback`;
  if (!clientId || !clientSecret) throw new Error("Google OAuth is not configured");
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

function signState(payload) {
  const secret = process.env.GMAIL_OAUTH_STATE_SECRET ||
    process.env.GMAIL_TOKEN_ENCRYPTION_KEY;
  if (!secret) throw new Error("GMAIL_OAUTH_STATE_SECRET is not configured");
  const nonce = crypto.randomBytes(24).toString("base64url");
  const body = `${nonce}.${Date.now()}.${payload}`;
  return `${body}.${crypto.createHmac("sha256", secret).update(body).digest("base64url")}`;
}

function verifyState(state, cookieNonce) {
  const secret = process.env.GMAIL_OAUTH_STATE_SECRET ||
    process.env.GMAIL_TOKEN_ENCRYPTION_KEY;
  if (!secret) throw new Error("GMAIL_OAUTH_STATE_SECRET is not configured");
  const parts = String(state).split(".");
  if (parts.length !== 4) throw new Error("Invalid OAuth state");
  const [nonce, timestampText, payload, signature] = parts;
  if (!cookieNonce || nonce !== cookieNonce) throw new Error("OAuth state is not bound to this browser");
  const body = `${nonce}.${timestampText}.${payload}`;
  const expected = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    throw new Error("Invalid OAuth state");
  }
  if (Date.now() - Number(timestampText) > STATE_TTL_MS) throw new Error("OAuth state expired");
  return payload;
}

function requestBucket(req) {
  const ip = String((process.env.VERCEL && req.headers["x-forwarded-for"]) || req.socket.remoteAddress || "unknown")
    .split(",")[0].trim();
  const now = Date.now();
  const bucket = sendLimit.get(ip) || { attempts: [], accepted: [], pending: 0 };
  bucket.attempts = bucket.attempts.filter(time => now - time < MINUTE);
  bucket.accepted = bucket.accepted.filter(time => now - time < HOUR);
  sendLimit.set(ip, bucket);
  return bucket;
}

function logLimit(event, bucket) {
  if (Date.now() >= diagnosticEnd) return;
  const expiry = (entries, windowMs) => entries.length
    ? new Date(entries[0] + windowMs).toISOString() : null;
  console.info("[SkillMatch limit]", event, {
    attempts: bucket.attempts.length, accepted: bucket.accepted.length, pending: bucket.pending,
    nextAttemptExpiry: expiry(bucket.attempts, MINUTE),
    nextSendExpiry: expiry(bucket.accepted, HOUR)
  });
}

function sharedLimit(res, reset, code) {
  const retry = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
  return sendJson(res, 429, { code, error: "SkillMatch limit reached. Try again later." },
    { "Retry-After": String(retry) });
}

function limitResponse(res, bucket, burst) {
  const entries = burst ? bucket.attempts : bucket.accepted;
  const windowMs = burst ? MINUTE : HOUR;
  const pendingOnly = !burst && entries.length < SEND_LIMIT_PER_HOUR;
  const reset = pendingOnly ? null : entries[0] + windowMs;
  const retry = pendingOnly ? 5 : Math.max(1, Math.ceil((reset - Date.now()) / 1000));
  const code = burst ? "REQUEST_LIMIT" : "LOCAL_SEND_LIMIT";
  logLimit(code, bucket);
  const error = burst ? "Too many application attempts." : "SkillMatch send limit reached.";
  return sendJson(res, 429, { code, error: error + " Try again later." }, { "Retry-After": String(retry) });
}

// Discard idle IPs even if they never make another request.
setInterval(() => {
  const now = Date.now();
  for (const [ip, bucket] of sendLimit) {
    if (!bucket.pending && !(bucket.attempts.at(-1) > now - MINUTE) &&
        !(bucket.accepted.at(-1) > now - HOUR)) sendLimit.delete(ip);
  }
}, MINUTE).unref();

function allowedRecipient() {
  const recipient = process.env.GMAIL_DEMO_RECIPIENT ||
    process.env.GMAIL_DEMO_RECIPIENTS?.split(",").map(value => value.trim()).filter(Boolean)[0];
  if (typeof recipient !== "string" || !recipient.trim()) {
    throw new Error("No authorized demo company email is configured");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient.trim())) {
    throw new Error("Configured demo recipient is invalid");
  }
  return recipient.toLowerCase();
}

function validatePdf(payload) {
  if (!payload.pdfBase64) throw new Error("A PDF resume attachment is required");
  const base64 = payload.pdfBase64.includes(",")
    ? payload.pdfBase64.split(",")[1]
    : payload.pdfBase64;
  if (!base64) throw new Error("Invalid PDF attachment");
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length > 4 * 1024 * 1024) throw new Error("PDF exceeds the 4 MB limit");
  if (buffer.subarray(0, 4).toString() !== "%PDF") throw new Error("Invalid PDF file");
  const filename = String(payload.resumeName || "resume.pdf")
    .replace(/[^a-zA-Z0-9._ -]/g, "")
    .slice(0, 120);
  return { buffer, filename: filename.toLowerCase().endsWith(".pdf") ? filename : `${filename}.pdf` };
}

async function requireFirebaseUser(req) {
  const authorization = req.headers.authorization || "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7).trim()
    : "";
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!token) throw new Error("Login is required before sending an application");
  if (!projectId) throw new Error("Firebase is not configured");

  let db;
  try {
    db = getAdminFirestore();
  } catch (error) {
    throw new Error(error.message);
  }
  const { getAuth } = require("firebase-admin/auth");
  const app = db.app;
  const decoded = await getAuth(app).verifyIdToken(token);
  if (!decoded?.uid) throw new Error("Invalid or expired login");
  return { projectId, uid: decoded.uid, token };
}

function base64Url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function buildRawMessage({ replyTo, recipient, candidateName, job, note, pdfBuffer, filename }) {
  const boundary = `skillmatch_${crypto.randomBytes(12).toString("hex")}`;
  const safeName = String(candidateName).replace(/[\r\n]/g, "").slice(0, 120);
  const safeReply = String(replyTo).replace(/[\r\n]/g, "").slice(0, 254);
  const safeJobTitle = String(job.title).replace(/[\r\n]/g, "").slice(0, 150);
  const safeCompany = String(job.company).replace(/[\r\n]/g, "").slice(0, 150);
  const safeNote = String(note || "Please find my application and resume attached.")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 2000);

  const text = [
    "New SkillMatch AI application",
    "",
    `Candidate: ${safeName}`,
    `Email: ${safeReply}`,
    `Position: ${safeJobTitle}`,
    `Company: ${safeCompany}`,
    "",
    `Message: ${safeNote}`,
    "",
    "Resume attached as a PDF."
  ].join("\n");

  const message = [
    // Let Gmail supply the authenticated account's default From address.
    `To: ${recipient}`,
    `Reply-To: ${safeReply}`,
    `Subject: Application for ${safeJobTitle} - ${safeName}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: 7bit",
    "",
    text,
    "",
    `--${boundary}`,
    'Content-Type: application/pdf; name="' + filename + '"',
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${filename}"`,
    "",
    pdfBuffer.toString("base64").match(/.{1,76}/g)?.join("\r\n") || "",
    `--${boundary}--`
  ].join("\r\n");

  return base64Url(Buffer.from(message));
}

module.exports = async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/api/gmail" && process.env.VERCEL) {
    const action = url.searchParams.get("action") || req.query?.action;
    if (["status", "auth-url", "callback", "send"].includes(action)) url.pathname += "/" + action;
  }
  if (req.method === "OPTIONS" && url.pathname === "/api/gmail/send" &&
      Date.now() < diagnosticEnd && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) {
    res.setHeader("X-SkillMatch-Limiter-Version", diagnosticVersion);
  }
  if (req.method === "OPTIONS") return sendJson(res, 204, {});

  if (req.method === "GET" && url.pathname === "/api/gmail/status") {
    const cookies = parseCookies(req);
    let personalConnected = false;
    let scopeError;
    const authorization = req.headers.authorization || "";
    const token = authorization.startsWith("Bearer ")
      ? authorization.slice(7).trim()
      : "";
    if (cookies[COOKIE_NAME] && token) {
      try {
        const authenticated = await requireFirebaseUser(req);
        const session = decryptRefreshSession(cookies[COOKIE_NAME]);
        if (session.uid === authenticated.uid) {
          const oauth = oauthClient(req);
          oauth.setCredentials({ refresh_token: session.refreshToken });
          personalConnected = await verifySender(oauth);
          if (!personalConnected) scopeError = SCOPE_ERROR;
          oauthLog("session", personalConnected ? "send-scope-verified" : "missing-send-scope");
        } else {
          oauthLog("session", "owner-mismatch");
        }
      } catch (error) {
        oauthLog("session", "verification-failed", error);
        return sendJson(res, 401, { error: "Gmail session could not be verified. Sign in and reconnect." });
      }
    } else {
      oauthLog("session", token ? "cookie-absent" : "firebase-token-absent");
    }
    return sendJson(res, 200, {
      authorizedAccountConfigured: Boolean(process.env.GMAIL_AUTHORIZED_REFRESH_TOKEN),
      personalGmailConnected: personalConnected,
      scopeError,
      recipientConfigured: Boolean(process.env.GMAIL_DEMO_RECIPIENT || process.env.GMAIL_DEMO_RECIPIENTS)
    });
  }

  if (req.method === "GET" && url.pathname === "/api/gmail/auth-url") {
    let stage = "firebase";
    try {
      const authenticated = await requireFirebaseUser(req);
      oauthLog(stage, "verified");
      stage = "redirect";
      const oauth = oauthClient(req);
      const callback = new URL(process.env.GOOGLE_OAUTH_REDIRECT_URI || "/api/gmail/callback", getBaseUrl(req));
      if (callback.pathname !== "/api/gmail/callback" ||
          (process.env.APP_ORIGIN && callback.origin !== new URL(process.env.APP_ORIGIN).origin)) {
        return sendJson(res, 503, { error: "Gmail callback configuration does not match APP_ORIGIN." });
      }
      if (callback.origin !== getBaseUrl(req)) {
        return sendJson(res, 400, { error: "Open SkillMatch at " + callback.origin + " to connect Gmail." });
      }
      stage = "state";
      const state = signState(`gmail-connect:${authenticated.uid}`);
      const nonce = state.split(".")[0];
      const authorizationUrl = oauth.generateAuthUrl({
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: true,
        state,
        scope: [SEND_SCOPE]
      });
      const secure = getBaseUrl(req).startsWith("https://");
      const cookie = `${OAUTH_STATE_COOKIE_NAME}=${encodeURIComponent(nonce)}; HttpOnly; SameSite=Lax; Path=/api/gmail/callback; Max-Age=600${secure ? "; Secure" : ""}`;
      oauthLog("authorization", "redirect-checked-state-issued");
      return sendJson(res, 200, { authorizationUrl }, { "Set-Cookie": cookie });
    } catch (error) {
      oauthLog(stage, "failed", error);
      const status = /Login is required|Invalid or expired login/.test(error.message) ? 401 : 503;
      // Show only our own fixed messages or a short error code, never provider details or secrets.
      const ours = /^(Login is required|Firebase |Google OAuth is not|GMAIL_\w+ is not|Failed to parse private key)/;
      const reason = ours.test(error.message) ? error.message.split(":")[0] : String(error.code || error.name);
      return sendJson(res, status, { error: `Gmail setup failed at "${stage}": ${reason}` });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/gmail/callback") {
    let stage = "callback-origin";
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    try {
      if (process.env.GOOGLE_OAUTH_REDIRECT_URI &&
          process.env.GOOGLE_OAUTH_REDIRECT_URI !== getBaseUrl(req) + url.pathname) {
        throw new Error("Unexpected callback URL");
      }
      stage = "state-cookie";
      const state = url.searchParams.get("state");
      const code = url.searchParams.get("code");
      const cookies = parseCookies(req);
      if (!cookies[OAUTH_STATE_COOKIE_NAME]) throw new Error("Missing state cookie");
      stage = "state-signature-or-expiry";
      const statePayload = verifyState(state, cookies[OAUTH_STATE_COOKIE_NAME]);
      stage = "session-owner";
      const uid = statePayload.replace(/^gmail-connect:/, "");
      if (!/^[A-Za-z0-9_-]+$/.test(uid)) throw new Error("Invalid Gmail session owner");
      oauthLog("callback", "origin-and-state-verified");
      stage = "consent";
      if (url.searchParams.has("error")) throw Object.assign(new Error("Consent failed"), { code: url.searchParams.get("error") });
      if (!code) throw new Error("Google OAuth code is missing");
      stage = "token-exchange";
      const oauth = oauthClient(req);
      const { tokens } = await oauth.getToken(code);
      stage = "send-scope";
      if (!await hasSendScope(oauth, tokens)) {
        throw Object.assign(new Error(SCOPE_ERROR), { code: "MISSING_SEND_SCOPE" });
      }
      oauthLog(stage, "granted");
      stage = "refresh-token";
      if (!tokens.refresh_token) throw new Error("Google did not return a refresh token. Revoke old access and reconnect.");
      oauthLog(stage, "received");
      stage = "session-storage";
      const encrypted = encryptRefreshSession(uid, tokens.refresh_token);
      const secure = getBaseUrl(req).startsWith("https://");
      const cookie = `${COOKIE_NAME}=${encodeURIComponent(encrypted)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure ? "; Secure" : ""}`;
      const clearStateCookie = `${OAUTH_STATE_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/api/gmail/callback; Max-Age=0${secure ? "; Secure" : ""}`;
      res.writeHead(302, {
        "Set-Cookie": [cookie, clearStateCookie],
        Location: "/?gmail=connected"
      });
      oauthLog(stage, "encrypted-cookie-issued");
      res.end();
    } catch (error) {
      oauthLog(stage, "failed", error);
      const secure = getBaseUrl(req).startsWith("https://");
      const clearStateCookie = `${OAUTH_STATE_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/api/gmail/callback; Max-Age=0${secure ? "; Secure" : ""}`;
      const denied = error.code === "MISSING_SEND_SCOPE";
      const clearSession = `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
      res.writeHead(302, {
        "Set-Cookie": denied || stage === "refresh-token" ? [clearStateCookie, clearSession] : clearStateCookie,
        Location: denied ? "/?gmail_error=missing_scope" : "/?gmail_error=failed"
      });
      res.end();
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/gmail/send") {
    const bucket = requestBucket(req);
    // Protect authentication and Firestore separately from the delivery quota.
    if (bucket.attempts.length >= Math.max(20, SEND_LIMIT_PER_HOUR)) {
      return limitResponse(res, bucket, true);
    }
    bucket.attempts.push(Date.now());
    logLimit("attempt", bucket);
    let durable;
    if (process.env.VERCEL) {
      try {
        const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
        durable = persistentLimiter(getAdminFirestore(), ip, SEND_LIMIT_PER_HOUR);
        const reset = await durable.attempt();
        if (reset) return sharedLimit(res, reset, "REQUEST_LIMIT");
      } catch {
        return sendJson(res, 503, { error: "Application protection is temporarily unavailable." });
      }
    }
    return submitApplication();

    async function submitApplication() {
      try {
        let authenticated;
        try {
          authenticated = await requireFirebaseUser(req);
        } catch (error) {
          const status = /Login is required|Invalid or expired login/.test(error.message) ? 401 : 503;
          return sendJson(res, status, { error: "Sign in again or check the server configuration." });
        }

        const payload = await readPayload(req);
        if (
          typeof payload.name !== "string" ||
          typeof payload.email !== "string" ||
          typeof payload.jobId !== "number"
        ) {
          return sendJson(res, 400, { error: "Name, email and job are required" });
        }
        const candidateName = payload.name.trim();
        const candidateEmail = payload.email.trim().toLowerCase();
        if (!candidateName) return sendJson(res, 400, { error: "A full name is required" });
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail)) {
          return sendJson(res, 400, { error: "A valid candidate email is required" });
        }
        if (!["authorized", "personal"].includes(payload.gmailSource)) {
          return sendJson(res, 400, { error: "Select a Gmail sending option" });
        }
        if (typeof payload.note !== "undefined" && typeof payload.note !== "string") {
          return sendJson(res, 400, { error: "Application note must be text" });
        }

        const job = jobs.find(item => item.id === Number(payload.jobId));
        if (!job) return sendJson(res, 404, { error: "Job not found" });
        if (job.status !== "Open") return sendJson(res, 409, { error: "This vacancy is closed" });

        const recipient = allowedRecipient();
        const recipientLower = recipient.toLowerCase();
        const recipientList = (process.env.GMAIL_DEMO_RECIPIENTS || "")
          .split(",")
          .map(value => typeof value === "string" ? value.trim().toLowerCase() : "")
          .filter(Boolean);
        if (recipientList.length && !recipientList.includes(recipientLower)) {
          return sendJson(res, 403, { error: "Recipient is not authorized" });
        }

        let db;
        try {
          db = getAdminFirestore();
        } catch (error) {
          return sendJson(res, 503, { error: "Sign in again or check the server configuration." });
        }
        const applicationRef = db.collection("users").doc(authenticated.uid)
          .collection("applications").doc(String(job.id));
        const existingApplication = await applicationRef.get();
        if (existingApplication.exists) {
          return sendJson(res, 409, { error: "You have already applied for this job" });
        }

        const source = payload.gmailSource === "authorized" ? "authorized" : "personal";
        const oauth = oauthClient(req);
        if (source === "authorized") {
          if (!process.env.GMAIL_AUTHORIZED_REFRESH_TOKEN) {
            return sendJson(res, 400, { error: "Authorized SkillMatch Gmail is not configured" });
          }
          oauth.setCredentials({ refresh_token: process.env.GMAIL_AUTHORIZED_REFRESH_TOKEN });
        } else {
          const cookies = parseCookies(req);
          if (!cookies[COOKIE_NAME]) {
            return sendJson(res, 401, { error: "Connect personal Gmail before sending" });
          }
          const session = decryptRefreshSession(cookies[COOKIE_NAME]);
          if (session.uid !== authenticated.uid) {
            return sendJson(res, 403, { error: "Personal Gmail is connected to another account" });
          }
          oauth.setCredentials({ refresh_token: session.refreshToken });
        }

        const { buffer, filename } = validatePdf(payload);
        const quota = requestBucket(req);
        if (quota.accepted.length + quota.pending >= SEND_LIMIT_PER_HOUR) {
          return limitResponse(res, quota, false);
        }
        // Reserve synchronously before awaiting Gmail so parallel sends cannot exceed the cap.
        const lease = durable && await durable.reserve(applicationRef);
        if (lease?.duplicate) return sendJson(res, 409, { error: "Application already submitted or in progress." });
        if (lease?.retry) return sharedLimit(res, lease.retry, "LOCAL_SEND_LIMIT");
        quota.pending++;
        let sent;
        try {
          if (!await verifySender(oauth)) {
            throw Object.assign(new Error(SCOPE_ERROR), { code: "MISSING_SEND_SCOPE" });
          }
          const gmail = google.gmail({ version: "v1", auth: oauth });
          const raw = buildRawMessage({
            replyTo: candidateEmail,
            recipient,
            candidateName: payload.name,
            job,
            note: payload.note,
            pdfBuffer: buffer,
            filename
          });
          sent = await gmail.users.messages.send({ userId: "me", requestBody: { raw } });
          if (!sent.data?.id) throw new Error("Gmail did not confirm message acceptance");
          // A subsequent history write failure does not undo an accepted email.
          quota.accepted.push(Date.now());
        } catch (error) {
          if (error.code === "MISSING_SEND_SCOPE" || missingScope(error)) {
            const personal = source === "personal";
            const headers = personal ? { "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` } : {};
            return sendJson(res, 403, {
              code: "MISSING_SEND_SCOPE",
              error: personal ? SCOPE_ERROR : "The SkillMatch Gmail sender needs gmail.send permission. Reauthorize the shared sender."
            }, headers);
          }
          const reason = error.response?.data?.error?.errors?.[0]?.reason;
          if (error.response?.status === 429 || error.code === 429 ||
              ["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"].includes(reason)) {
            return sendJson(res, 429, { code: "GMAIL_API_LIMIT", error: "Google Gmail API limit reached. Try again later." });
          }
          return sendJson(res, 502, { error: source === "personal"
            ? "Gmail could not confirm delivery. Check Sent mail and reconnect Personal Gmail if needed."
            : "SkillMatch Gmail could not confirm delivery. Check the shared sender configuration." });
        } finally {
          quota.pending--;
          if (lease && !sent?.data?.id) await lease.finish(null).catch(() => {});
          logLimit("settled", requestBucket(req));
        }

        try {
          const record = {
            jobId: job.id,
            jobTitle: job.title,
            company: job.company,
            location: job.location,
            status: "Submitted",
            note: typeof payload.note === "string" ? payload.note.slice(0, 2000) : "",
            gmailMessageId: sent.data.id,
            createdAt: new Date()
          };
          if (lease) await lease.finish(record);
          else await applicationRef.create(record);
        } catch (error) {
          if (error.code === 6 || /already exists/i.test(error.message || "")) {
            return sendJson(res, 409, {
              error: "You have already applied for this job",
              gmailMessageId: sent.data.id
            });
          }
          return sendJson(res, 502, {
            error: "Gmail accepted the message, but application history could not be saved",
            gmailMessageId: sent.data.id
          });
        }

        return sendJson(res, 200, {
          success: true,
          gmailMessageId: sent.data.id,
          recipient,
          gmailSource: source,
          message: "Gmail accepted and queued the application"
        });
      } catch (error) {
        return sendJson(res, 502, { error: "Gmail could not accept the application" });
      }
    }
  }

  return sendJson(res, 404, { error: "Gmail endpoint not found" });
};
