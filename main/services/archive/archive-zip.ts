// archive-zip.ts — packing an archive export without stopping the server.
//
// Each file is deflated by node's zlib, whose asynchronous form works off the main
// thread, one file at a time: it takes one of the four threads every file read and
// write in the server shares. fflate lays the zip out.

import { promisify } from "node:util";
import * as zlib from "node:zlib";

import { Zip, type ZipInputFile } from "fflate";

const deflateRaw = promisify<Uint8Array, zlib.ZlibOptions, Uint8Array>(zlib.deflateRaw);

/** `files` as a zip. Takes each out of `files` once it is packed, so the unpacked bytes are let go as the zip grows. */
export async function packZip(files: Map<string, Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const zip = new Zip((err, part) => {
    if (err) throw err;
    parts.push(part);
  });
  for (const [name, bytes] of files) {
    // Copied: a small result is a view of a 16 KB buffer, and would keep all of it.
    const packed = new Uint8Array(await deflateRaw(bytes, { level: 6 }));
    const file: ZipInputFile = { filename: name, size: bytes.length, crc: zlib.crc32(bytes), compression: 8 };
    const at = parts.length;
    zip.add(file);
    file.ondata!(null, packed, true);
    // fflate writes a streamed entry's checksum and sizes after its data, and a
    // reader taking the file front to back (an import does) then finds the entry's
    // end by looking for four marker bytes, which packed data can hold by chance:
    // about one 40 MB archive in 35 would not import. They are known here, so they
    // go in the header, where a zip that was not streamed has them. The 16 bytes
    // they took are kept, as padding in the header's extra field, since fflate has
    // counted them; left as a gap between entries, macOS's own unzip refuses the file.
    const [header, data, trailer] = parts.splice(at) as [Uint8Array, Uint8Array, Uint8Array];
    header[6]! &= ~8;
    header.set(trailer.subarray(4, 16), 14);
    header[28] = trailer.length;
    trailer.fill(0).set([0x35, 0xd9, trailer.length - 4]); // 0xD935: alignment padding, as zipalign writes it
    parts.push(header, trailer, data);
    files.delete(name);
  }
  zip.end();
  return Buffer.concat(parts);
}
