# Harvey LAB 2.0 on Mike

Runs the 2 public sample tasks of Harvey's [Legal Agent Benchmark 2.0](https://www.harvey.ai/blog/introducing-legal-agent-benchmark-2-0) through Mike's API and grades the deliverables against their rubrics. Harvey keeps the other 98 tasks and its official grader private, so these scores use the proxy rubrics published with the samples and are not comparable to Harvey's leaderboard.

Only this README and the scripts are in git. The Harvey material the scripts need is downloaded below, and the downloads and results are git-ignored.

## Scripts

- `scripts/stage.py <task-dir> <out-dir>`: prepares a matter for upload. It puts each file's folder path into its name, because Mike's project view is flat, and converts each `.eml`, which Mike cannot ingest, into a `.docx`. It stops if two files would get the same name.
- `scripts/run.mjs <task-id> <model> <label>`: creates a project, uploads the staged files, sends the task instruction to the project chat and saves the events and deliverable in `results/<task-id>__<label>/`. Use a new label for each run: it refuses an existing directory. It stops if a matter file fails processing or the turn ends with an error. When the agent saves two documents with the same name, the later one keeps the name and the earlier one gets its document ID as a prefix.
- `scripts/grade.mjs <run-dir> [judge-model]`: judges each rubric criterion pass or fail with Harvey's judge prompt, by default with `eu.anthropic.claude-sonnet-4-6` on Bedrock at temperature 0. A task passes only if every criterion does. A judge answer without a pass or fail verdict is retried, then stops the grading. It refuses a run whose turn ended with an error.

## Run

Before a run:

- Run Mike locally, for example with Docker Compose (see `docs/local-development.md`), and install the backend's dependencies (`npm ci --prefix backend`).
- Create an account in Mike for the runs, and choose the model the task should run with, for example under Settings → API Keys → Amazon Bedrock → Model Selections.
- Tell `run.mjs` where Mike is and who to sign in as:
  - `MIKE_EMAIL` and `MIKE_PASSWORD`: the account (required).
  - `MIKE_API_URL`: the backend, `http://localhost:3001` by default.
  - `MIKE_ORIGIN`: the web app's origin, which the backend trusts for signed-in requests. Defaults to `FRONTEND_URL`, then `http://localhost:3000`.
  - Each setting is also read from the repository's root `.env` when it is not set in the environment.
- Give `grade.mjs` Bedrock credentials for the judge: `AWS_REGION`, and either a Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK` or an IAM access key in `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (plus `AWS_SESSION_TOKEN` for temporary credentials). `grade.mjs` converts deliverables to text with macOS's `textutil`.
- Raise the backend's stream timeouts, for example `STREAM_FIRST_CHUNK_TIMEOUT_MS=900000` and `STREAM_CHUNK_TIMEOUT_MS=600000` in `backend/.env`, then restart the backend. Opus can think on these matters for longer than the 2-minute default without sending any output.

```sh
cd harvey-lab2
# Matter files and data/train.jsonl from huggingface.co/datasets/harveyai/legalagentbenchmark-2.0
hf download harveyai/legalagentbenchmark-2.0 --repo-type dataset --include "tasks/*" --include "data/*" --local-dir .
# Judge prompt from github.com/harveyai/harvey-labs
curl -fL --create-dirs -o docs/rubric_criterion.txt https://raw.githubusercontent.com/harveyai/harvey-labs/main/lab_core/evaluation/prompts/rubric_criterion.txt

python3 -I scripts/stage.py tasks/litigation-sample staged/litigation-sample
node scripts/run.mjs litigation-sample bedrock/eu.anthropic.claude-opus-5-5 opus-5-5
node scripts/grade.mjs results/litigation-sample__opus-5-5
```

Keep both `--include` patterns: without them the download also fetches the dataset's `README.md`, which would overwrite this one.

## Results (2026-12-22, Opus 5.5 on Bedrock eu-central-1)

| Task | Turn | Criteria passed | All pass |
|---|---|---|---|
| Litigation: witness interview outline (67 files, 68 criteria) | 430 s, 20 tool calls | 57 / 68 (83.8%) | no |
| Transactional: disclosure schedules (54 files, 44 criteria) | 577 s, 12 tool calls | 32 / 44 (72.7%) | no |

Each task was run once and graded by a single judge, so expect a few points of noise.
