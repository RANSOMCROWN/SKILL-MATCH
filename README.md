# SkillMatch AI

SkillMatch AI helps candidates compare a resume with 50 sample vacancies at 10 fictional companies. It ranks jobs by skill overlap, highlights missing skills, and tracks applications in a private candidate history.

**The vacancies are fictional. Email delivery is real.** Submitting an application sends the selected PDF to the configured demo recipient. Use an inbox you control.

## Features

- Register and sign in with Firebase Email/Password, then save a candidate profile in Firestore.
- Analyze a text-based PDF up to 4 MiB or enter skills manually. Gemini analysis is optional and requires consent.
- Search jobs and filter by company, location and vacancy status. Closed vacancies cannot receive applications.
- Send from a connected personal Gmail account or a configured shared sender. Both use the Gmail send permission.
- Check application history and prevent duplicate submissions. The server applies a short request throttle and an hourly delivery quota.

## Run locally

Use Node.js 24 and npm. In PowerShell, run the following commands from a new checkout.

```powershell
git clone https://github.com/RANSOMCROWN/SKILL-MATCH.git
Set-Location SKILL-MATCH
npm ci
Copy-Item .env.example .env
```

Fill in the local `.env` using the configuration guide below. Keep any service account file outside the checkout. Start the server with `npm start` and open [localhost on port 3003](http://localhost:3003). Open the site through the server so the API routes are available.

## Configuration

| Service | Setup |
| --- | --- |
| Firebase Authentication | Enable Email/Password sign-in and authorize the development hostname. Copy the Firebase web app settings into the corresponding `FIREBASE_*` fields. |
| Firestore | Create a database and review [firestore.rules](firestore.rules) before publishing rules. These rules restrict candidate records to their owners and reserve application writes for the backend. |
| Firebase Admin | Set `FIREBASE_SERVICE_ACCOUNT_PATH` to a private JSON file outside the repository. Alternatively, set `FIREBASE_SERVICE_ACCOUNT_JSON` in a secure server environment. Use one method. |
| Gemini | Set `GEMINI_API_KEY` to enable AI analysis. Without a key, skill matching still works. If consent is given, the server attempts to redact contact details before sending extracted text to Gemini. |
| Google OAuth | Enable the Gmail API, configure the consent screen and create a Web application client. Register the exact redirect URI below. Use the `gmail.send` scope and include any required test users. |
| Gmail | Configure the recipient and allowlist. Generate independent random values for the OAuth state secret and token encryption key. Keep them stable between restarts. A shared sender additionally requires its own offline refresh token. |

The default local callback is `http://localhost:3003/api/gmail/callback`. If you change the port, update the app origin, callback and Google client together.

## Tests and build

| Command | Purpose |
| --- | --- |
| `npm test` | Run offline tests for OAuth, sender selection, PDF transport, duplicate protection and rate limits. Gmail and Firestore calls are mocked. |
| `npm run build` | Check the page script and API handlers, then copy the frontend to `dist/index.html`. |
| `npm start` | Run the local Node.js server and API. |

## Project layout

- [DSATLprotoType.html](DSATLprotoType.html) contains the existing frontend.
- [server.js](server.js) serves the local app.
- [api/](api/) contains the jobs, analysis, Firebase configuration and Gmail handlers.
- [data/jobs.js](data/jobs.js) defines the sample jobs and companies.
- [lib/](lib/) contains upload parsing and Firestore quota transactions.
- [test/](test/) contains the automated tests.

## Privacy and operational notes

Only Firebase web configuration is returned by the configuration endpoint. Keep service account keys, OAuth secrets, refresh tokens and real resumes out of Git. Personal Gmail sessions use an encrypted HTTP-only cookie bound to the signed-in Firebase user.

The app processes PDF uploads in memory. A sent attachment remains in the sender's and recipient's mail systems. If delivery is uncertain, check Sent mail before retrying. Gmail acceptance and saving history are separate operations.

The local limiter uses process memory. On Vercel the server also uses Firestore transactions to coordinate workers and temporarily reserve an application while sending.
