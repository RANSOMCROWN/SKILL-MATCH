const fs = require("node:fs");
const path = require("node:path");
const html = fs.readFileSync("DSATLprotoType.html", "utf8");
for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(code);
for (const name of ["analyze", "firebase-config", "gmail", "jobs"]) require("../api/" + name);
fs.mkdirSync("dist", { recursive: true });
if (fs.readdirSync("dist").some(name => name !== "index.html")) throw Error("Unexpected public files in dist");
fs.writeFileSync(path.join("dist", "index.html"), html);
console.log("Validated handlers and built SkillMatch homepage");
