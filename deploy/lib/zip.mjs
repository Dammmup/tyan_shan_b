/** A zip writer without dependencies: enough for a dozen files with plain names. */
import fs from 'node:fs';
import zlib from 'node:zlib';

export function zip(target, files, date = new Date()) {
  const time =
    (date.getHours() << 11) |
    (date.getMinutes() << 5) |
    (date.getSeconds() >> 1);
  const day =
    ((date.getFullYear() - 1980) << 9) |
    ((date.getMonth() + 1) << 5) |
    date.getDate();
  const parts = [];
  const directory = [];
  let offset = 0;
  const push = (...buffers) => {
    for (const b of buffers) {
      parts.push(b);
      offset += b.length;
    }
  };

  for (const { name, file, data } of files) {
    const raw = data ?? fs.readFileSync(file);
    const packed = zlib.deflateRawSync(raw);
    const stored = packed.length >= raw.length;
    const body = stored ? raw : packed;
    const nameBytes = Buffer.from(name, 'utf8');

    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0); // version needed
    head.writeUInt16LE(0x0800, 2); // names are UTF-8
    head.writeUInt16LE(stored ? 0 : 8, 4);
    head.writeUInt16LE(time, 6);
    head.writeUInt16LE(day, 8);
    head.writeUInt32LE(zlib.crc32(raw), 10);
    head.writeUInt32LE(body.length, 14);
    head.writeUInt32LE(raw.length, 18);
    head.writeUInt16LE(nameBytes.length, 22);
    head.writeUInt16LE(0, 24);

    const entry = Buffer.alloc(14); // comment, disk, attributes: all zero
    entry.writeUInt32LE(offset, 10);
    directory.push(
      Buffer.from('PK\x01\x02\x14\x00', 'latin1'),
      head,
      entry,
      nameBytes,
    );
    push(Buffer.from('PK\x03\x04', 'latin1'), head, nameBytes, body);
  }

  const start = offset;
  push(...directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(offset - start, 12);
  end.writeUInt32LE(start, 16);
  push(end);
  fs.writeFileSync(target, Buffer.concat(parts));
}
