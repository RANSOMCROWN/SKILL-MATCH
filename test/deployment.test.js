const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const readPayload = require("../lib/payload");
const limiter = require("../lib/limits");

test("4 MiB PDF survives multipart upload under Vercel's default limit", async () => {
  const bytes = Buffer.alloc(4 * 1024 * 1024);
  bytes.write("%PDF-");
  const form = new FormData();
  form.append("resume", new Blob([bytes], { type: "application/pdf" }), "cv.pdf");
  form.append("metadata", JSON.stringify({ jobId: 1, consent: false }));
  const upload = new Response(form);
  const headers = { "content-type": upload.headers.get("content-type") };
  const body = Buffer.from(await upload.arrayBuffer());
  assert.ok(body.length < 4500000);
  for (const req of [{ body, headers }, Object.assign(Readable.from([body]), { headers })]) {
    const decoded = await readPayload(req);
    assert.equal(decoded.jobId, 1);
    assert.equal(decoded.consent, false);
    assert.ok(Buffer.from(decoded.pdfBase64, "base64").equals(bytes));
  }
  const parsed = { resumeText: "React SQL" };
  assert.deepEqual(await readPayload({ headers: {}, body: parsed }), parsed);
});

test("separate workers share Firestore quotas, release failed sends and prevent duplicate jobs", async t => {
  const old = process.env;
  process.env = { GMAIL_TOKEN_ENCRYPTION_KEY: "test" };
  t.after(() => { process.env = old; });
  let now = 10000000;
  t.mock.method(Date, "now", () => now);
  const docs = new Map();
  const ref = path => ({ path, collection: key => ref(path + "/" + key), doc: id => ref(path + "/" + id) });
  const tx = {
    get: async doc => ({ exists: docs.has(doc.path), data: () => structuredClone(docs.get(doc.path)) }),
    set: (doc, value) => docs.set(doc.path, structuredClone(value)),
    create: (doc, value) => { assert.ok(!docs.has(doc.path)); docs.set(doc.path, value); },
    delete: doc => docs.delete(doc.path)
  };
  const db = { collection: ref, runTransaction: fn => fn(tx) };
  const worker = () => limiter(db, "test-ip", 5);
  for (let i = 0; i < 20; i++) assert.equal(await worker().attempt(), 0);
  assert.equal(await worker().attempt(), now + 60000);
  now += 60000;
  assert.equal(await worker().attempt(), 0);
  const first = await worker().reserve(ref("job"));
  assert.ok((await worker().reserve(ref("job"))).duplicate);
  await first.finish(null);
  const retry = await worker().reserve(ref("job"));
  await retry.finish({ status: "Submitted" });
  assert.ok((await worker().reserve(ref("job"))).duplicate);
  for (let i = 0; i < 4; i++) {
    const lease = await worker().reserve(ref("job" + i));
    await lease.finish({ status: "Submitted" });
  }
  assert.equal((await worker().reserve(ref("extra"))).retry, now + 3600000);
  now += 3600000;
  assert.ok((await worker().reserve(ref("extra"))).finish);
  now += 120001;
  assert.ok((await worker().reserve(ref("extra"))).finish);
});
