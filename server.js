require("dotenv").config({ quiet: true });
const http = require("http");
const fs = require("fs");
const path = require("path");
const jobsHandler = require("./api/jobs");
const analyzeHandler = require("./api/analyze");
const gmailHandler = require("./api/gmail");
const configHandler = require("./api/firebase-config");

const root = __dirname;
const origin = new URL(process.env.APP_ORIGIN || "http://localhost:3003");
const port = Number(process.env.PORT || origin.port || 3003);
const mimeTypes = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml"
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === "/api/firebase-config" || url.pathname === "/api/config") {
    req.url = url.pathname + url.search;
    return configHandler(req, res);
  }
  if (url.pathname.startsWith("/api/gmail")) {
    req.url = url.pathname + url.search;
    return gmailHandler(req, res);
  }
  if (url.pathname === "/api/analyze") {
    req.url = url.pathname + url.search;
    return analyzeHandler(req, res);
  }
  if (url.pathname === "/api/jobs" || url.pathname.startsWith("/api/jobs/")) {
    req.url = url.pathname + url.search;
    return jobsHandler(req, res);
  }

  const relativePath = url.pathname === "/" ? "DSATLprotoType.html" : url.pathname.slice(1);
  const filePath = path.resolve(root, relativePath);
  if (relativePath !== "DSATLprotoType.html") {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.stat(filePath, (error, stats) => {
    if (error || !stats.isFile()) {
      if (url.pathname.startsWith("/api/")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "API endpoint not found" }));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": mimeTypes[path.extname(filePath).toLowerCase()] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(port, () => {
  console.log(`SkillMatch AI running at http://localhost:${port}`);
});
