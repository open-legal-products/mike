// Create the object-storage bucket the local e2e stack uses and install the
// bucket CORS policy on it, the way docker-compose's createbucket service and
// .github/workflows/e2e.yml do with the AWS CLI. scripts/e2e-local-stack.sh
// runs this so that a machine needs no AWS CLI.
//
// Reads the policy (the output of docker/storage-cors.mjs) on stdin, and the
// endpoint, credentials and bucket from the R2_* variables.
import {
  BucketAlreadyOwnedByYou,
  CreateBucketCommand,
  PutBucketCorsCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const { R2_ENDPOINT_URL, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME } = process.env;
if (!R2_ENDPOINT_URL || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET_NAME) {
  console.error("e2e-storage-bucket: R2_ENDPOINT_URL, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET_NAME are required");
  process.exit(2);
}

let policy = "";
for await (const chunk of process.stdin) policy += chunk;
const cors = JSON.parse(policy);

const client = new S3Client({
  endpoint: R2_ENDPOINT_URL,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
});

// The server accepts connections a moment after the container starts.
const deadline = Date.now() + 60_000;
for (;;) {
  try {
    await client.send(new CreateBucketCommand({ Bucket: R2_BUCKET_NAME }));
    break;
  } catch (error) {
    if (error instanceof BucketAlreadyOwnedByYou || error?.name === "BucketAlreadyExists") break;
    if (Date.now() > deadline) throw error;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}
await client.send(new PutBucketCorsCommand({ Bucket: R2_BUCKET_NAME, CORSConfiguration: cors }));
console.log(`Object storage ready: ${R2_ENDPOINT_URL} (bucket ${R2_BUCKET_NAME})`);
