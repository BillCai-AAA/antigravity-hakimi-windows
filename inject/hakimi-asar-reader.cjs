'use strict';

const fs = require('node:fs');

/**
 * 零外部依赖的 ASAR 文件读取器（纯 Node.js fs）。
 *
 * ASAR 二进制格式：
 *   [0..3]   uint32LE: outer pickle payload size (固定 4)
 *   [4..7]   uint32LE: header pickle total size
 *   [8..11]  uint32LE: inner pickle payload size
 *   [12..15] uint32LE: header JSON byte length
 *   [16..]   UTF-8 JSON header
 *   dataOffset = 8 + headerPickleSize
 */
function readAsarHeader(fd) {
  const statSize = fs.fstatSync(fd).size;
  if (statSize < 16) {
    throw new Error('Invalid ASAR archive: file too small');
  }
  const prefix = Buffer.alloc(16);
  const bytesRead = fs.readSync(fd, prefix, 0, 16, 0);
  if (bytesRead < 16) {
    throw new Error('Invalid ASAR archive: truncated header');
  }
  const headerPickleSize = prefix.readUInt32LE(4);
  const jsonSize = prefix.readUInt32LE(12);
  if (
    jsonSize === 0 ||
    jsonSize > 64 * 1024 * 1024 ||
    headerPickleSize < jsonSize + 8 ||
    16 + jsonSize > statSize ||
    8 + headerPickleSize > statSize
  ) {
    throw new Error('Invalid ASAR archive: malformed header size');
  }
  const jsonBuf = Buffer.alloc(jsonSize);
  const jsonRead = fs.readSync(fd, jsonBuf, 0, jsonSize, 16);
  if (jsonRead < jsonSize) {
    throw new Error('Invalid ASAR archive: truncated header JSON');
  }
  const header = JSON.parse(jsonBuf.toString('utf8'));
  const dataOffset = 8 + headerPickleSize;
  return { header, dataOffset };
}

function locateEntry(header, relPath) {
  const parts = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean);
  let node = header;
  for (const part of parts) {
    if (!node || !node.files || !Object.prototype.hasOwnProperty.call(node.files, part)) {
      return null;
    }
    node = node.files[part];
  }
  return node;
}

/**
 * 从指定 app.asar 中读取单个文件 Buffer（仅支持常规打包文件，不依赖 @electron/asar）。
 */
function readFileFromAsar(asarPath, relPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const { header, dataOffset } = readAsarHeader(fd);
    const entry = locateEntry(header, relPath);
    if (!entry || entry.unpacked) {
      throw new Error(`Entry not found or unpacked in ASAR: ${relPath}`);
    }
    const size = Number(entry.size);
    const offset = Number(entry.offset);
    const statSize = fs.fstatSync(fd).size;
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error(`Invalid entry metadata for: ${relPath}`);
    }
    if (size > 64 * 1024 * 1024 || dataOffset + offset + size > statSize) {
      throw new Error(`ASAR entry out of bounds: ${relPath}`);
    }
    const out = Buffer.alloc(size);
    if (size > 0) {
      const n = fs.readSync(fd, out, 0, size, dataOffset + offset);
      if (n < size) {
        throw new Error(`Truncated ASAR entry: ${relPath}`);
      }
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 从 app.asar 读取 package.json 的 version 字段；失败返回 null。
 */
function readAppVersionFromAsar(asarPath) {
  try {
    if (!asarPath || !fs.existsSync(asarPath)) return null;
    const raw = readFileFromAsar(asarPath, 'package.json').toString('utf8');
    const pkg = JSON.parse(raw);
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

module.exports = {
  readFileFromAsar,
  readAppVersionFromAsar,
};
