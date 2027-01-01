'use strict';
/**
 * Copies in the person's own Atlas cluster.
 *
 * Each copy is stored as a file in a separate database, tyan_shan_backups. The
 * old working database in the same cluster is never read or written here.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const env = require('./env');
const { toDelete } = require('./retention');
const { mongo, plainUri, sha256File, withClient } = require('./mongo');

/** The free Atlas cluster holds 512 MB, and the old data is in there too. */
const MAX_BYTES = 250 * 1024 * 1024;

async function withBucket(uri, fn) {
  return withClient(
    await plainUri(uri),
    (client) => {
      const db = client.db(env.CLOUD_DB);
      return fn(new mongo.GridFSBucket(db, { bucketName: 'copies' }), db);
    },
    { serverSelectionTimeoutMS: 12_000, retryWrites: true },
  );
}

const list = (bucket) =>
  bucket.find({ 'metadata.complete': true }).sort({ uploadDate: -1 }).toArray();

/** Upload a verified local copy, read it back and compare. */
async function upload(uri, file, meta, keepDays) {
  return withBucket(uri, async (bucket, db) => {
    const name = meta.name;
    const existing = await bucket
      .find({ filename: name, 'metadata.complete': true })
      .toArray();
    if (!existing.length) {
      const stream = bucket.openUploadStream(name, {
        metadata: {
          at: new Date(meta.at),
          sha256: meta.sha256,
          counts: meta.counts,
          complete: false,
        },
      });
      await pipeline(fs.createReadStream(file), stream);
      const hash = createHash('sha256');
      for await (const chunk of bucket.openDownloadStream(stream.id))
        hash.update(chunk);
      if (hash.digest('hex') !== meta.sha256) {
        await bucket.delete(stream.id);
        throw new Error('Облачная копия не совпала с исходной');
      }
      await db
        .collection('copies.files')
        .updateOne({ _id: stream.id }, { $set: { 'metadata.complete': true } });
    }
    // Leftovers of interrupted uploads, then copies past their time.
    const hourAgo = new Date(Date.now() - 3600_000);
    const broken = bucket.find({
      'metadata.complete': false,
      uploadDate: { $lt: hourAgo },
    });
    for (const f of await broken.toArray()) await bucket.delete(f._id);
    const copies = (await list(bucket)).map((f) => ({
      id: f._id,
      name: f.filename,
      at: f.metadata.at,
      size: f.length,
    }));
    for (const old of toDelete(copies, { keepDays, maxBytes: MAX_BYTES }))
      await bucket.delete(old.id);
  });
}

/** Copies in the cloud, newest first. */
const listCopies = (uri) =>
  withBucket(uri, async (bucket) =>
    (await list(bucket)).map((f) => ({
      name: f.filename,
      at: f.metadata.at,
      size: f.length,
      sha256: f.metadata.sha256,
      counts: f.metadata.counts,
      id: String(f._id),
    })),
  );

async function download(uri, copy, file) {
  await withBucket(uri, async (bucket) => {
    await pipeline(
      bucket.openDownloadStream(new mongo.ObjectId(copy.id)),
      fs.createWriteStream(file),
    );
  });
  if ((await sha256File(file)) !== copy.sha256)
    throw new Error('Копия скачалась с ошибкой, попробуйте ещё раз');
}

/** Can we write there? Used when the address is first entered. */
async function check(uri) {
  await withClient(
    await plainUri(uri),
    async (client) => {
      const c = client.db(env.CLOUD_DB).collection('connection_check');
      await c.updateOne(
        { _id: 'check' },
        { $set: { at: new Date() } },
        { upsert: true },
      );
      await c.drop().catch(() => undefined);
    },
    { serverSelectionTimeoutMS: 20_000 },
  );
}

module.exports = { check, download, listCopies, upload };
