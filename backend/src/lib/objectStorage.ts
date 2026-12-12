// Durable file storage on Cloudflare R2 (S3-compatible) — the same setup as
// the Niikat app's media storage, but for a PRIVATE bucket: client documents
// (RCs, ID proofs, insurance papers…) must never be publicly reachable, so
// files are only ever read back through the API (auth + org checks) and the
// bucket needs no public URL.
//
// Why: the Render service's own disk is wiped on every deploy and restart,
// so anything written there (the old local-disk fallback in
// document.controller) silently disappears. Objects in R2 survive deploys,
// restarts and instance moves, for every organisation.
//
// Configure with R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and
// R2_BUCKET (an API token scoped to that one bucket, Object Read & Write).
// R2_ENDPOINT overrides the endpoint (local testing against an S3 emulator).
import { Readable } from "stream";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";

/** Prefix on Document.filePath marking an object stored in R2 (then the object key). */
export const R2_PATH_PREFIX = "r2:";

const accountId = process.env.R2_ACCOUNT_ID;
const accessKeyId = process.env.R2_ACCESS_KEY_ID;
const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
const bucket = process.env.R2_BUCKET;
const endpoint = process.env.R2_ENDPOINT || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined);

const client = endpoint && accessKeyId && secretAccessKey && bucket
  ? new S3Client({
      region: "auto",
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
      // Same as Niikat: newer SDKs add checksum headers R2 doesn't expect.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    })
  : null;

export function isObjectStorageConfigured(): boolean {
  return client !== null;
}

function requireClient(): S3Client {
  if (!client) throw new Error("Object storage is not configured (R2_* env vars missing)");
  return client;
}

export async function putObject(key: string, body: Buffer, contentType: string): Promise<void> {
  await requireClient().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, ContentLength: body.length }));
}

/** The object's bytes as a stream, or null if it doesn't exist. */
export async function getObjectStream(key: string): Promise<Readable | null> {
  try {
    const r = await requireClient().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return (r.Body as Readable | undefined) ?? null;
  } catch (e) {
    const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) return null;
    throw e;
  }
}

export async function deleteObject(key: string): Promise<void> {
  await requireClient().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}
