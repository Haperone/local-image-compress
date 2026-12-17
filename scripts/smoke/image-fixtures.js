"use strict";

const assert = require("node:assert/strict");

const VALID_JPEG_EOI = Uint8Array.from([0xff, 0xd9]);
const VALID_JPEG_OUTPUT = Uint8Array.from(Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAMDAwMDAwQEBAQFBQUFBQcHBgYHBwsICQgJCAsRCwwLCwwLEQ8SDw4PEg8bFRMTFRsfGhkaHyYiIiYwLTA+PlQBAwMDAwMDBAQEBAUFBQUFBwcGBgcHCwgJCAkICxELDAsLDAsRDxIPDg8SDxsVExMVGx8aGRofJiIiJjAtMD4+VP/CABEIAAEAAQMBEQACEQEDEQH/xAAmAAEAAAAAAAAAAAAAAAAAAAAJAQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAAqj//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8Af//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Af//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Af//Z",
  "base64"
));
const VALID_PNG_OUTPUT = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
));

function cloneArrayBuffer(view) {
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

function createValidJpegBytes(byteLength = null) {
  const targetLength = byteLength || VALID_JPEG_OUTPUT.byteLength;
  assert(targetLength >= VALID_JPEG_OUTPUT.byteLength, "JPEG fixture cannot be truncated and remain valid");
  const bytes = new Uint8Array(targetLength);
  bytes.set(VALID_JPEG_OUTPUT.subarray(0, VALID_JPEG_OUTPUT.byteLength - VALID_JPEG_EOI.byteLength), 0);
  bytes.set(VALID_JPEG_EOI, bytes.byteLength - VALID_JPEG_EOI.byteLength);
  return bytes;
}

function createValidJpegOutput(byteLength = VALID_JPEG_OUTPUT.byteLength) {
  return cloneArrayBuffer(createValidJpegBytes(byteLength));
}

function createValidEncodedOutput(format = "jpeg", byteLength = null) {
  if (format === "png") {
    return cloneArrayBuffer(VALID_PNG_OUTPUT);
  }
  return createValidJpegOutput(byteLength || VALID_JPEG_OUTPUT.byteLength);
}

function pngCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createPngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const dataBytes = Buffer.from(data);
  const chunk = Buffer.alloc(12 + dataBytes.length);
  chunk.writeUInt32BE(dataBytes.length, 0);
  typeBytes.copy(chunk, 4);
  dataBytes.copy(chunk, 8);
  chunk.writeUInt32BE(pngCrc32(chunk.subarray(4, 8 + dataBytes.length)), 8 + dataBytes.length);
  return chunk;
}

function createPngWithoutIdat() {
  const signatureAndIhdr = VALID_PNG_OUTPUT.subarray(0, 33);
  const iend = VALID_PNG_OUTPUT.subarray(VALID_PNG_OUTPUT.byteLength - 12);
  const textChunk = createPngChunk("tEXt", Buffer.from("Comment\0missing-idat", "ascii"));
  const bytes = new Uint8Array(signatureAndIhdr.byteLength + textChunk.byteLength + iend.byteLength);
  bytes.set(signatureAndIhdr, 0);
  bytes.set(textChunk, signatureAndIhdr.byteLength);
  bytes.set(iend, signatureAndIhdr.byteLength + textChunk.byteLength);
  return cloneArrayBuffer(bytes);
}

function createTruncatedPngChunk() {
  const bytes = new Uint8Array(61);
  bytes.set(VALID_PNG_OUTPUT.subarray(0, 33), 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(33, 32);
  bytes.set(Buffer.from("IDAT", "ascii"), 37);
  return cloneArrayBuffer(bytes);
}

function createZeroWidthPng() {
  const bytes = new Uint8Array(VALID_PNG_OUTPUT);
  bytes[16] = 0;
  bytes[17] = 0;
  bytes[18] = 0;
  bytes[19] = 0;
  return bytes;
}

function findJpegMarkerOffset(bytes, marker) {
  for (let offset = 0; offset < bytes.byteLength - 1; offset += 1) {
    if (bytes[offset] === 0xff && bytes[offset + 1] === marker) {
      return offset;
    }
  }
  return -1;
}

function concatUint8Arrays(parts) {
  const length = parts.reduce((total, part) => total + part.byteLength, 0);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function createJpegWithoutSos() {
  const sosOffset = findJpegMarkerOffset(VALID_JPEG_OUTPUT, 0xda);
  assert(sosOffset > 0, "JPEG fixture must include an SOS marker");
  return cloneArrayBuffer(concatUint8Arrays([
    VALID_JPEG_OUTPUT.subarray(0, sosOffset),
    VALID_JPEG_EOI
  ]));
}

function readUint32BE(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function assertValidPngFixture(bytes) {
  assert(bytes.byteLength >= 57, "PNG fixture must be large enough for IHDR, IDAT, and IEND");
  assert(Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "PNG fixture has an invalid signature");
  assert(Buffer.from(bytes.subarray(12, 16)).toString("ascii") === "IHDR", "PNG fixture must start with IHDR");
  assert(readUint32BE(bytes, 16) > 0 && readUint32BE(bytes, 20) > 0, "PNG fixture must have non-zero dimensions");
  assert(Buffer.from(bytes).includes(Buffer.from("IDAT")), "PNG fixture must include IDAT");
  assert(Buffer.from(bytes.subarray(bytes.byteLength - 8, bytes.byteLength - 4)).toString("ascii") === "IEND", "PNG fixture must end with IEND");
}

function assertValidJpegFixture(bytes) {
  assert(bytes.byteLength > 100, "JPEG fixture must be more than an SOI/EOI envelope");
  assert(bytes[0] === 0xff && bytes[1] === 0xd8, "JPEG fixture must start with SOI");
  assert(bytes[bytes.byteLength - 2] === 0xff && bytes[bytes.byteLength - 1] === 0xd9, "JPEG fixture must end with EOI");
  assert(findJpegMarkerOffset(bytes, 0xc0) > 0 || findJpegMarkerOffset(bytes, 0xc2) > 0, "JPEG fixture must include an SOF marker");
  assert(findJpegMarkerOffset(bytes, 0xda) > 0, "JPEG fixture must include an SOS marker");
}

assertValidPngFixture(VALID_PNG_OUTPUT);
assertValidJpegFixture(VALID_JPEG_OUTPUT);

module.exports = {
  VALID_JPEG_OUTPUT, cloneArrayBuffer, createValidJpegBytes, createValidJpegOutput, createValidEncodedOutput,
  createPngWithoutIdat, createTruncatedPngChunk, createZeroWidthPng, createJpegWithoutSos
};
