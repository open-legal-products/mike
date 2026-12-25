// Grade a run's deliverable against the task rubric, LAB-style: one judge call per
// criterion, binary pass/fail, all-pass headline. Judge: Claude Sonnet 4.6 on Bedrock.
// Usage: node grade.mjs <run-dir> [judge-model-id]
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
const LAB = join(dirname(fileURLToPath(import.meta.url)), ".."); // harvey-lab2/
const REPO = join(LAB, "..");

const [runDir, judge = "eu.anthropic.claude-sonnet-4-6"] = process.argv.slice(2);
const meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
if (meta.error) { console.error(`${runDir}: the turn ended with an error, so there is nothing to grade.`); process.exit(2); }
const task = readFileSync(join(LAB, "data/train.jsonl"), "utf8").trim().split("\n").map(JSON.parse).find(t => t.id === meta.taskId);
const template = readFileSync(join(LAB, "docs/rubric_criterion.txt"), "utf8");

// Bedrock credentials from the environment (never printed): a Bedrock API key in
// AWS_BEARER_TOKEN_BEDROCK, or an IAM access key in AWS_ACCESS_KEY_ID and
// AWS_SECRET_ACCESS_KEY (plus AWS_SESSION_TOKEN for temporary credentials).
const env = name => process.env[name]?.trim() || undefined;
const region = env("AWS_REGION") ?? env("AWS_DEFAULT_REGION");
if (!region) { console.error("Set AWS_REGION to the Bedrock region of the judge model (see harvey-lab2/README.md)."); process.exit(2); }
const bearer = env("AWS_BEARER_TOKEN_BEDROCK");
let aws;
if (bearer) {
  aws = { fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${bearer}` } }) };
} else if (env("AWS_ACCESS_KEY_ID") && env("AWS_SECRET_ACCESS_KEY")) {
  // aws4fetch signs the requests; the backend's dependencies include it.
  const require = createRequire(join(REPO, "backend/package.json"));
  let AwsClient;
  try { ({ AwsClient } = require("aws4fetch")); }
  catch { console.error("Install the backend's dependencies (npm ci --prefix backend) to sign requests with an access key."); process.exit(2); }
  aws = new AwsClient({ accessKeyId: env("AWS_ACCESS_KEY_ID"), secretAccessKey: env("AWS_SECRET_ACCESS_KEY"), sessionToken: env("AWS_SESSION_TOKEN"), region, service: "bedrock" });
} else {
  console.error("Set AWS_BEARER_TOKEN_BEDROCK, or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, for the judge (see harvey-lab2/README.md).");
  process.exit(2);
}

// Deliverable text: each expected file converted to plain text. A missing file fails its criteria.
const deliverables = {};
for (const c of task.rubric) for (const d of c.deliverables) deliverables[d] ??= null;
for (const d of Object.keys(deliverables)) {
  const p = join(runDir, d);
  if (existsSync(p)) deliverables[d] = execFileSync("textutil", ["-convert", "txt", "-stdout", p], { encoding: "utf8", maxBuffer: 64 << 20 });
}
const altDocx = Object.values(deliverables).some(v => v === null);

async function judgeOne(c) {
  const parts = c.deliverables.map(d => deliverables[d] === null ? null : `### ${d}\n${deliverables[d]}`);
  if (parts.some(p => p === null)) return { title: c.title, verdict: "fail", reasoning: "deliverable missing" };
  // One pass, so inserted text is never read as a placeholder or as replacement syntax.
  const values = { task_description: task.title, agent_output: parts.join("\n\n"), criterion_title: c.title, match_criteria: c.match_criteria };
  const prompt = template.replace(/\{\{|\}\}|\{(task_description|agent_output|criterion_title|match_criteria)\}/g, (t, k) => k ? values[k] : t[0]);
  for (let attempt = 0; ; attempt++) {
    const r = await aws.fetch(`https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(judge)}/converse`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: [{ text: prompt }] }], inferenceConfig: { temperature: 0, maxTokens: 1024 } }) });
    if (r.status === 429 || r.status >= 500) { if (attempt > 6) throw new Error(`judge ${r.status}`); await new Promise(s => setTimeout(s, 2000 * (attempt + 1))); continue; }
    if (!r.ok) throw new Error(`judge ${r.status} ${(await r.text()).slice(0, 300)}`);
    const out = (await r.json()).output.message.content.map(x => x.text ?? "").join("");
    // A malformed judge answer is retried, then fails the grading; it is never scored as the model's result.
    let verdict, reasoning;
    try { const j = JSON.parse(out.match(/\{[\s\S]*\}/)[0]); verdict = String(j.verdict).toLowerCase(); reasoning = j.reasoning; } catch {}
    if (verdict === "pass" || verdict === "fail") return { title: c.title, verdict, reasoning };
    if (attempt > 2) throw new Error(`judge gave no pass/fail verdict for "${c.title}": ${out.slice(0, 300)}`);
  }
}

const results = new Array(task.rubric.length);
let next = 0;
await Promise.all(Array.from({ length: 6 }, async () => { while (next < task.rubric.length) { const i = next++; results[i] = { id: `C-${String(i + 1).padStart(3, "0")}`, ...(await judgeOne(task.rubric[i])) }; } }));
const passed = results.filter(r => r.verdict === "pass").length;
const summary = { task: meta.taskId, model: meta.model, judge, n_criteria: results.length, n_passed: passed, pass_rate: +(passed / results.length).toFixed(3), all_pass: passed === results.length, score: passed === results.length ? 1 : 0, missing_deliverable: altDocx, criteria_results: results };
writeFileSync(join(runDir, "scores.json"), JSON.stringify(summary, null, 1));
console.log(`${basename(runDir)}: ${passed}/${results.length} criteria passed (${(100 * passed / results.length).toFixed(1)}%), all-pass=${summary.all_pass}`);
