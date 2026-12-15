const companies = [
  { name: "NovaGrid Labs", location: "Bangalore" },
  { name: "PixelForge Systems", location: "Pune" },
  { name: "CloudHarbor Technologies", location: "Hyderabad" },
  { name: "DataMint Analytics", location: "Remote" },
  { name: "BrightStack Solutions", location: "Chennai" },
  { name: "Nexora Digital", location: "Gurgaon" },
  { name: "OrbitSec India", location: "Mumbai" },
  { name: "GreenByte Software", location: "Noida" },
  { name: "VectorWorks AI", location: "Bengaluru" },
  { name: "Asterion Platforms", location: "Kolkata" }
];

const roleTemplates = [
  { title: "Software Developer", skills: ["Java", "SQL", "Git"], type: "0-2 years", salary: "5-8 LPA" },
  { title: "Frontend Developer", skills: ["JavaScript", "React", "Git"], type: "0-2 years", salary: "5-7 LPA" },
  { title: "Backend Developer", skills: ["Java", "SQL", "REST APIs"], type: "1-3 years", salary: "6-10 LPA" },
  { title: "Full Stack Developer", skills: ["React", "Node.js", "SQL"], type: "1-3 years", salary: "7-12 LPA" },
  { title: "Data Analyst", skills: ["Python", "SQL", "Excel"], type: "Fresher", salary: "4-6 LPA" },
  { title: "Python Developer", skills: ["Python", "SQL", "Git"], type: "0-2 years", salary: "5-8 LPA" },
  { title: "Cloud Trainee", skills: ["Linux", "Git", "AWS"], type: "Fresher", salary: "4-7 LPA" },
  { title: "QA Automation Engineer", skills: ["JavaScript", "Testing", "Git"], type: "1-2 years", salary: "5-9 LPA" },
  { title: "DevOps Engineer", skills: ["Linux", "Docker", "CI/CD"], type: "2-4 years", salary: "8-14 LPA" },
  { title: "Machine Learning Associate", skills: ["Python", "Pandas", "Machine Learning"], type: "1-3 years", salary: "7-11 LPA" }
];

const extraLocations = ["Bangalore", "Pune", "Hyderabad", "Remote", "Chennai", "Gurgaon", "Mumbai", "Noida"];

const jobs = companies.flatMap((company, companyIndex) =>
  [0, 1, 2, 3, 4].map(roleOffset => {
    const roleIndex = (companyIndex * 3 + roleOffset) % roleTemplates.length;
    const role = roleTemplates[roleIndex];
    const id = companyIndex * 5 + roleOffset + 1;
    return {
      id,
      title: role.title,
      company: company.name,
      location: roleIndex % 4 === 3 ? "Remote" : extraLocations[(companyIndex + roleIndex) % extraLocations.length],
      experience: role.type,
      salary: role.salary,
      status: id % 13 === 0 ? "Closed" : "Open",
      employmentType: roleIndex % 5 === 4 ? "Contract" : "Full-time",
      requiredSkills: role.skills,
      description: `Join ${company.name} to build reliable ${role.title.toLowerCase()} solutions, collaborate with cross-functional teams, and deliver production-ready features.`,
      aiExplanation: `${role.title} roles at ${company.name} match the strongest areas of the candidate profile.`
    };
  })
);

module.exports = { companies, jobs };
