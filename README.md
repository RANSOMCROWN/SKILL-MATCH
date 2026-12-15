# SkillMatch AI

SkillMatch matches candidates with 50 sample jobs. Only the configured demonstration recipient can receive applications. Users choose whether to submit a resume for Gemini analysis.

## Local setup

Use Node.js 24. Run npm ci, copy .env.example to .env, fill in local settings, then run npm start. Open http://localhost:3003. Keep service account files outside the repository. Run npm test for offline tests with mocked email delivery and npm run build to create dist/index.html.

## Production

Use Vercel Hobby with the Other framework preset and the included vercel.json. Only dist is served as static content. Set production variables in Vercel before deploying. Use the HTTPS site origin with no trailing slash for APP_ORIGIN and append /api/gmail/callback for GOOGLE_OAUTH_REDIRECT_URI. Register that exact URI on the Google web OAuth client. Enable Gmail API and request only gmail.send. Complete Google verification where required before general access.

Enable Firebase Email/Password sign-in and add the production hostname to authorized domains. Check Firestore rules against firestore.rules before publishing changes. Production uses FIREBASE_SERVICE_ACCOUNT_JSON instead of a local path. Give production its own stable random encryption and state secrets. Keep credentials out of Git, previews, logs and client bundles.

Use a controlled test recipient. The shared sender requires its own offline Gmail refresh token. Personal Gmail uses a browser-bound encrypted cookie scoped to the Firebase account. Localhost grants do not transfer to a production domain. The production limiter uses Firestore transactions and private delivery leases. Each IP has a short burst limit and an hourly accepted-message limit. A worker interruption after Gmail accepts a message can leave history incomplete. Check Sent before retrying an ambiguous result.

The PDF limit is 4 MiB. The API accepts multipart uploads in memory. Gemini is optional and uses local matching on provider failure. Monitor provider quotas and the Firestore document count.
