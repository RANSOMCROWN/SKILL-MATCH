const readPayload = require("../lib/payload");
const { jobs } = require("../data/jobs");

const skillCatalog = [
  "Java", "Python", "SQL", "React", "Spring Boot", "Git", "JavaScript", "Node.js",
  "REST APIs", "HTML", "CSS", "TypeScript", "Docker", "AWS", "Linux", "CI/CD",
  "Testing", "Pandas", "Excel", "Machine Learning", "Kubernetes", "Redis", "Kafka",
  "Tableau", "Terraform", "Microservices", "Data Structures"
];

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.end(JSON.stringify(body));
}

function sanitizeText(text) {
  return String(text || "")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email removed]")
    .replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, "[phone removed]")
    .replace(/https?:\/\/\S+/gi, "[link removed]")
    .replace(/\b(?:linkedin|github)\.com\/\S+/gi, "[link removed]")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .slice(0, 12000);
}

function identifySkills(text) {
  const normalized = text.toLowerCase();
  return skillCatalog.filter(skill => {
    const escaped = skill.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i").test(normalized);
  });
}

function fallbackExplanation(job, matchedSkills, missingSkills) {
  if (matchedSkills.length === 0) {
    return `${job.title} at ${job.company} requires skills that are not currently detected. Learning ${missingSkills.join(", ")} is the clearest next step.`;
  }
  if (missingSkills.length === 0) {
    return `Strong deterministic fit: your resume includes every listed required skill (${matchedSkills.join(", ")}) for this role.`;
  }
  return `You match ${matchedSkills.join(", ")}. Adding ${missingSkills.join(", ")} would improve your fit for ${job.title} at ${job.company}.`;
}

async function extractPdf(base64Pdf) {
  if (!base64Pdf) return "";
  const base64 = base64Pdf.includes(",") ? base64Pdf.split(",")[1] : base64Pdf;
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length > 4 * 1024 * 1024) throw new Error("PDF exceeds the 4 MB limit");
  if (buffer.subarray(0, 4).toString() !== "%PDF") throw new Error("Invalid PDF file");

  // unpdf ships a serverless build of PDF.js that needs no native canvas package.
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  try {
    const { text } = await extractText(pdf, { mergePages: true });
    return text || "";
  } finally {
    await pdf.loadingTask.destroy();
  }
}

async function askGemini(prompt, apiKey) {
  const configuredModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const models = [...new Set([configuredModel, "gemini-3.5-flash-lite", "gemini-3-flash-preview", "gemini-flash-latest"])];


  for (const model of models) {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 1200,
            responseMimeType: "application/json"
          }
        })
      }
    );

    if (response.ok) {
      const data = await response.json();
      return data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("") || "";
    }

    await response.body?.cancel();
    if (response.status !== 404 && response.status !== 429 && response.status !== 503) break;
  }

  throw new Error("Gemini unavailable");
}

async function geminiSkillsAndSummary(resumeText, deterministicSkills) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const prompt = [
    "Analyze the resume text below.",
    "Only return valid JSON with keys: skills, summary, explanations.",
    "skills must be an array of concise technical/professional skill names.",
    "summary must be one short paragraph.",
    "explanations must be an object containing one short explanation for each role title in the supplied resume/job context.",
    "Keep explanations factual and separate personal identity information from professional qualifications.",
    "Do not infer name, email, phone, address, age, gender, or any identity information.",
    "Resume text:",
    resumeText,
    "Deterministically detected skills:",
    deterministicSkills.join(", "),
    "Relevant role context:",
    jobs.slice(0, 20).map(job => `${job.title} at ${job.company}: ${(job.requiredSkills || []).join(", ")}`).join("\n")
  ].join("\n");

  const text = await askGemini(prompt, apiKey);
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd < jsonStart) throw new Error("Gemini returned invalid JSON");
  return JSON.parse(text.slice(jsonStart, jsonEnd + 1));
}

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") return sendJson(res, 204, {});
  if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });

  return analyze();
  async function analyze() {
    try {
      const payload = await readPayload(req);
      let resumeText = sanitizeText(payload.resumeText || "");
      if (payload.pdfBase64) resumeText = sanitizeText(await extractPdf(payload.pdfBase64));
      if (!resumeText.trim()) return sendJson(res, 400, { error: "No resume text could be extracted" });

      const deterministicSkills = identifySkills(resumeText);
      let aiResult = null;
      let aiStatus = "deterministic-fallback";
      let geminiError = null;

      if (payload.consent === true) {
        try {
          aiResult = await geminiSkillsAndSummary(resumeText, deterministicSkills);
          if (aiResult?.skills) aiStatus = "gemini";
        } catch (error) {
          aiStatus = "deterministic-fallback";
          geminiError = "Gemini unavailable. Using local matching.";
        }
      }

      const detectedSkills = aiResult?.skills && Array.isArray(aiResult.skills)
        ? [...new Set([...deterministicSkills, ...aiResult.skills.map(skill => String(skill).trim()).filter(Boolean)])]
        : deterministicSkills;

      const rankedJobs = jobs.map(job => {
        const candidate = new Set(detectedSkills.map(skill => skill.toLowerCase()));
        const matchedSkills = job.requiredSkills.filter(skill => candidate.has(skill.toLowerCase()));
        const missingSkills = job.requiredSkills.filter(skill => !candidate.has(skill.toLowerCase()));
        const matchPercentage = job.requiredSkills.length
          ? Math.round((matchedSkills.length / job.requiredSkills.length) * 100)
          : 0;
        const aiExplanation = aiStatus === "gemini"
          && aiResult?.explanations
          && typeof aiResult.explanations[job.title] === "string"
          ? aiResult.explanations[job.title]
          : fallbackExplanation(job, matchedSkills, missingSkills);
        return {
          id: job.id,
          title: job.title,
          company: job.company,
          location: job.location,
          experience: job.experience,
          salary: job.salary,
          status: job.status,
          description: job.description,
          matchPercentage,
          matchedSkills,
          missingSkills,
          aiExplanation
        };
      }).sort((a, b) => b.matchPercentage - a.matchPercentage || a.id - b.id);

      return sendJson(res, 200, {
        consent: payload.consent === true,
        aiStatus,
        skills: detectedSkills,
        summary: aiResult?.summary || "Your resume skills provide a basis for deterministic job matching and targeted skill-gap planning.",
        jobs: rankedJobs,
        sentToGemini: aiStatus === "gemini",
        geminiError: aiStatus === "gemini" ? null : geminiError
      });
    } catch (error) {
      return sendJson(res, 400, { error: "Resume analysis failed. Check the PDF format and size." });
    }
  }
};
