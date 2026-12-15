// Accept Vercel's parsed JSON and Node request streams. Never persist resume bytes.
module.exports = async function readPayload(req) {
  const type = req.headers["content-type"] || "";
  let raw = req.body;
  if (raw == null) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      const data = Buffer.from(chunk);
      size += data.length;
      if (size > 6 * 1024 * 1024) throw Error("Request too large");
      chunks.push(data);
    }
    raw = Buffer.concat(chunks);
  }
  if (/^multipart\/form-data/i.test(type)) {
    const form = await new Response(raw, { headers: { "content-type": type } }).formData();
    const file = form.get("resume");
    if (!file || !file.size || file.size > 4 * 1024 * 1024) throw Error("Invalid PDF size");
    const data = JSON.parse(form.get("metadata"));
    return { ...data, pdfBase64: Buffer.from(await file.arrayBuffer()).toString("base64") };
  }
  return typeof raw === "string" || Buffer.isBuffer(raw) ? JSON.parse(raw.toString("utf8")) : raw;
};
