const { jobs, companies } = require("../data/jobs");

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.end(JSON.stringify(body));
}

function calculateMatch(job, candidateSkills) {
  const candidate = new Set(candidateSkills.map(skill => skill.toLowerCase()));
  const matchedSkills = job.requiredSkills.filter(skill => candidate.has(skill.toLowerCase()));
  const missingSkills = job.requiredSkills.filter(skill => !candidate.has(skill.toLowerCase()));
  const percentage = job.requiredSkills.length
    ? Math.round((matchedSkills.length / job.requiredSkills.length) * 100)
    : 0;

  return { ...job, matchPercentage: percentage, matchedSkills, missingSkills };
}

module.exports = (req, res) => {
  if (req.method === "OPTIONS") return sendJson(res, 204, {});

  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const company = url.searchParams.get("company") || "";
    const location = url.searchParams.get("location") || "";
    const status = url.searchParams.get("status") || "";
    const employmentType = url.searchParams.get("employmentType") || "";
    const experience = url.searchParams.get("experience") || "";
    const sort = url.searchParams.get("sort") || "match";
    const candidateSkills = (url.searchParams.get("skills") || "")
      .split(",")
      .map(skill => skill.trim())
      .filter(Boolean);

    let results = jobs.filter(job => {
      if (q && !`${job.title} ${job.company} ${job.description} ${job.requiredSkills.join(" ")}`.toLowerCase().includes(q)) return false;
      if (company && job.company !== company) return false;
      if (location && job.location !== location) return false;
      if (status && job.status !== status) return false;
      if (employmentType && job.employmentType !== employmentType) return false;
      if (experience && job.experience !== experience) return false;
      return true;
    }).map(job => calculateMatch(job, candidateSkills));

    if (sort === "company") results.sort((a, b) => a.company.localeCompare(b.company));
    else if (sort === "title") results.sort((a, b) => a.title.localeCompare(b.title));
    else results.sort((a, b) => b.matchPercentage - a.matchPercentage || a.id - b.id);

    return sendJson(res, 200, {
      total: results.length,
      count: results.length,
      companies: companies.map(item => item.name),
      locations: [...new Set(jobs.map(job => job.location))],
      statuses: ["Open", "Closed"],
      employmentTypes: ["Full-time", "Contract"],
      experiences: [...new Set(jobs.map(job => job.experience))],
      jobs: results
    });
  }

  return sendJson(res, 405, { error: "Method not allowed" });
};
