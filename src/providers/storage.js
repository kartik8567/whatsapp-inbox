// Object storage for media files: S3 (MinIO locally) or an in-memory map for tests.
import { S3Client, PutObjectCommand, GetObjectCommand, HeadBucketCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';

export function createStorage(env) {
  if (env.STORAGE_PROVIDER === 'memory') return createMemoryStorage();
  const s3 = new S3Client({
    region: env.S3_REGION,
    endpoint: env.S3_ENDPOINT,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    credentials: env.S3_ACCESS_KEY_ID ? { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY } : undefined,
  });
  const Bucket = env.S3_BUCKET;
  return {
    kind: 's3',
    async ensureBucket() {
      try { await s3.send(new HeadBucketCommand({ Bucket })); }
      catch (err) {
        if (err?.$metadata?.httpStatusCode !== 404 && err?.name !== 'NotFound') throw err;
        await s3.send(new CreateBucketCommand({ Bucket }));
      }
    },
    ping: () => s3.send(new HeadBucketCommand({ Bucket })),
    put: (key, body, contentType) => s3.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType })),
    async get(key) {
      const r = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
      return { stream: r.Body, contentType: r.ContentType, contentLength: r.ContentLength };
    },
  };
}

export function createMemoryStorage() {
  const objects = new Map();
  return {
    kind: 'memory',
    objects,
    ensureBucket: async () => {},
    ping: async () => {},
    async put(key, body, contentType) { objects.set(key, { body: Buffer.from(body), contentType }); },
    async get(key) {
      const o = objects.get(key);
      if (!o) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      return { stream: Readable.from(o.body), contentType: o.contentType, contentLength: o.body.length };
    },
  };
}
