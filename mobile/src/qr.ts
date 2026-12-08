/* MyShopSwift mobile — QR Code encoder (typed copy of public/assets/qr.js).
 * Byte mode, versions 1-10, ECC L/M/Q/H. No dependencies, so the Clubcard QR is
 * drawn locally from the opaque payload the server sends — no network image.
 * mobile/tests/clubcard.test.js asserts this produces the same module matrix as
 * the website's encoder. */
/* eslint-disable */
export type QRMatrix = { size: number; version: number; ecc: string; mask: number; modules: boolean[][] };


  let MAX_VERSION = 10;
  let ECC_ORDINAL: Record<string, number> = { L: 0, M: 1, Q: 2, H: 3 };
  let FORMAT_BITS: Record<string, number> = { L: 1, M: 0, Q: 3, H: 2 };
  // Index = version (1..10). Source: ISO/IEC 18004 table 9.
  let ECC_PER_BLOCK = [
    [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
    [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
    [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
    [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28]
  ];
  let NUM_BLOCKS = [
    [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
    [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
    [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
    [-1, 1, 1, 2, 4, 4, 6, 6, 8, 8, 11]
  ];

  function utf8Bytes(str: any) {
    if (typeof TextEncoder !== "undefined") return Array.prototype.slice.call(new TextEncoder().encode(str));
    let out = [], s = unescape(encodeURIComponent(str));
    for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
    return out;
  }

  function numRawDataModules(ver: any) {
    let size = ver * 4 + 17;
    let result = size * size;
    result -= 8 * 8 * 3;          // finders + separators
    result -= 15 * 2 + 1;         // format info + dark module
    result -= (size - 16) * 2;    // timing
    if (ver >= 2) {
      let n = Math.floor(ver / 7) + 2;
      result -= (n - 1) * (n - 1) * 25;
      result -= (n - 2) * 2 * 20;
      if (ver >= 7) result -= 6 * 3 * 2; // version info
    }
    return result;
  }
  function numDataCodewords(ver: any, ecc: any) {
    return Math.floor(numRawDataModules(ver) / 8) - ECC_PER_BLOCK[ecc][ver] * NUM_BLOCKS[ecc][ver];
  }

  // ---- Reed-Solomon over GF(256) / 0x11D ----
  function rsMul(x: any, y: any) {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  }
  function rsDivisor(degree: any) {
    let result: number[] = [];
    for (let i = 0; i < degree - 1; i++) result.push(0);
    result.push(1);
    let root = 1;
    for (let j = 0; j < degree; j++) {
      for (let k = 0; k < result.length; k++) {
        result[k] = rsMul(result[k], root);
        if (k + 1 < result.length) result[k] ^= result[k + 1];
      }
      root = rsMul(root, 0x02);
    }
    return result;
  }
  function rsRemainder(data: any, divisor: any) {
    let result = divisor.map(function () { return 0; });
    data.forEach(function (b: any) {
      let factor = b ^ result.shift();
      result.push(0);
      divisor.forEach(function (coef: any, i: any) { result[i] ^= rsMul(coef, factor); });
    });
    return result;
  }

  function appendBits(bits: any, val: any, len: any) {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  }

  function alignmentPositions(ver: any) {
    if (ver === 1) return [];
    let n = Math.floor(ver / 7) + 2;
    let step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
    let result = [6];
    for (let pos = ver * 4 + 10; result.length < n; pos -= step) result.splice(1, 0, pos);
    return result;
  }

  function encodeImpl(text: any, opts: any): any {
    let eccName = ((opts && opts.ecc) || "M").toUpperCase();
    if (!(eccName in ECC_ORDINAL)) throw new Error("Unknown ECC level");
    let ecc = ECC_ORDINAL[eccName];
    let data = utf8Bytes(String(text));

    let version = 0, capacityBits = 0, usedBits = 0;
    for (let v = 1; v <= MAX_VERSION; v++) {
      capacityBits = numDataCodewords(v, ecc) * 8;
      usedBits = 4 + (v < 10 ? 8 : 16) + data.length * 8;
      if (usedBits <= capacityBits) { version = v; break; }
    }
    if (!version) throw new Error("Text too long for this QR encoder");

    let bits: number[] = [];
    appendBits(bits, 0x4, 4);                       // byte mode
    appendBits(bits, data.length, version < 10 ? 8 : 16);
    data.forEach(function (b: any) { appendBits(bits, b, 8); });
    appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
    appendBits(bits, 0, (8 - (bits.length % 8)) % 8);
    for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) appendBits(bits, pad, 8);
    let dataCodewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      dataCodewords.push(byte);
    }

    // ---- split into blocks, add ECC, interleave ----
    let numBlocks = NUM_BLOCKS[ecc][version], blockEccLen = ECC_PER_BLOCK[ecc][version];
    let rawCodewords = Math.floor(numRawDataModules(version) / 8);
    let numShort = numBlocks - (rawCodewords % numBlocks);
    let shortLen = Math.floor(rawCodewords / numBlocks);
    let blocks = [], divisor = rsDivisor(blockEccLen);
    for (let b = 0, k = 0; b < numBlocks; b++) {
      let len = shortLen - blockEccLen + (b < numShort ? 0 : 1);
      let dat = dataCodewords.slice(k, k + len);
      k += len;
      let ec = rsRemainder(dat, divisor);
      if (b < numShort) dat.push(0); // placeholder so columns line up
      blocks.push(dat.concat(ec));
    }
    let all: number[] = [];
    for (let col = 0; col < blocks[0].length; col++) {
      blocks.forEach(function (blk: any, bi: any) {
        if (col !== shortLen - blockEccLen || bi >= numShort) all.push(blk[col]);
      });
    }

    // ---- draw function patterns ----
    let size = version * 4 + 17;
    let modules: boolean[][] = [], isFn: boolean[][] = [];
    for (let y = 0; y < size; y++) {
      modules.push(new Array(size).fill(false));
      isFn.push(new Array(size).fill(false));
    }
    function setFn(x: any, y: any, dark: any) { modules[y][x] = dark; isFn[y][x] = true; }

    for (let t = 0; t < size; t++) { setFn(6, t, t % 2 === 0); setFn(t, 6, t % 2 === 0); }
    function finder(cx: any, cy: any) {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
        let dist = Math.max(Math.abs(dx), Math.abs(dy)), xx = cx + dx, yy = cy + dy;
        if (xx >= 0 && xx < size && yy >= 0 && yy < size) setFn(xx, yy, dist !== 2 && dist !== 4);
      }
    }
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
    let ap = alignmentPositions(version);
    for (let a = 0; a < ap.length; a++) for (let c = 0; c < ap.length; c++) {
      if ((a === 0 && c === 0) || (a === 0 && c === ap.length - 1) || (a === ap.length - 1 && c === 0)) continue;
      for (let dy2 = -2; dy2 <= 2; dy2++) for (let dx2 = -2; dx2 <= 2; dx2++)
        setFn(ap[a] + dx2, ap[c] + dy2, Math.max(Math.abs(dx2), Math.abs(dy2)) !== 1);
    }

    function drawFormat(mask: any) {
      let d = (FORMAT_BITS[eccName] << 3) | mask, rem = d;
      for (let i2 = 0; i2 < 10; i2++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      let fmt = ((d << 10) | rem) ^ 0x5412;
      function bit(i3: any) { return ((fmt >>> i3) & 1) !== 0; }
      for (let i4 = 0; i4 <= 5; i4++) setFn(8, i4, bit(i4));
      setFn(8, 7, bit(6)); setFn(8, 8, bit(7)); setFn(7, 8, bit(8));
      for (let i5 = 9; i5 < 15; i5++) setFn(14 - i5, 8, bit(i5));
      for (let i6 = 0; i6 < 8; i6++) setFn(size - 1 - i6, 8, bit(i6));
      for (let i7 = 8; i7 < 15; i7++) setFn(8, size - 15 + i7, bit(i7));
      setFn(8, size - 8, true);
    }
    drawFormat(0); // reserve format area

    if (version >= 7) {
      let rem2 = version;
      for (let i8 = 0; i8 < 12; i8++) rem2 = (rem2 << 1) ^ ((rem2 >>> 11) * 0x1f25);
      let vbits = (version << 12) | rem2;
      for (let i9 = 0; i9 < 18; i9++) {
        let dark = ((vbits >>> i9) & 1) !== 0, ax = size - 11 + (i9 % 3), ay = Math.floor(i9 / 3);
        setFn(ax, ay, dark); setFn(ay, ax, dark);
      }
    }

    // ---- place data bits in zig-zag ----
    let bitIdx = 0, totalBits = all.length * 8;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        for (let jj = 0; jj < 2; jj++) {
          let x = right - jj, upward = ((right + 1) & 2) === 0, yPos = upward ? size - 1 - vert : vert;
          if (!isFn[yPos][x] && bitIdx < totalBits) {
            modules[yPos][x] = ((all[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
            bitIdx++;
          }
        }
      }
    }

    // ---- choose mask with lowest penalty ----
    function applyMask(mask: any) {
      for (let yy = 0; yy < size; yy++) for (let xx = 0; xx < size; xx++) {
        let inv;
        switch (mask) {
          case 0: inv = (xx + yy) % 2 === 0; break;
          case 1: inv = yy % 2 === 0; break;
          case 2: inv = xx % 3 === 0; break;
          case 3: inv = (xx + yy) % 3 === 0; break;
          case 4: inv = (Math.floor(xx / 3) + Math.floor(yy / 2)) % 2 === 0; break;
          case 5: inv = ((xx * yy) % 2) + ((xx * yy) % 3) === 0; break;
          case 6: inv = (((xx * yy) % 2) + ((xx * yy) % 3)) % 2 === 0; break;
          default: inv = (((xx + yy) % 2) + ((xx * yy) % 3)) % 2 === 0;
        }
        if (!isFn[yy][xx] && inv) modules[yy][xx] = !modules[yy][xx];
      }
    }
    function penalty() {
      let result = 0, dark = 0, n = size;
      function runPenalty(getter: any) {
        let p = 0;
        for (let i = 0; i < n; i++) {
          let run = 1, prev = getter(i, 0);
          for (let j = 1; j < n; j++) {
            let cur = getter(i, j);
            if (cur === prev) { run++; if (run === 5) p += 3; else if (run > 5) p++; }
            else { run = 1; prev = cur; }
          }
          // finder-like 1:1:3:1:1 patterns with 4 light modules either side
          for (let s = 0; s + 11 <= n; s++) {
            let pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0], pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1], m1 = true, m2 = true;
            for (let q = 0; q < 11; q++) {
              let val = getter(i, s + q) ? 1 : 0;
              if (val !== pat1[q]) m1 = false;
              if (val !== pat2[q]) m2 = false;
            }
            if (m1) p += 40;
            if (m2) p += 40;
          }
        }
        return p;
      }
      result += runPenalty(function (i: any, j: any) { return modules[i][j]; });
      result += runPenalty(function (i: any, j: any) { return modules[j][i]; });
      for (let y2 = 0; y2 < n - 1; y2++) for (let x2 = 0; x2 < n - 1; x2++) {
        let cc = modules[y2][x2];
        if (cc === modules[y2][x2 + 1] && cc === modules[y2 + 1][x2] && cc === modules[y2 + 1][x2 + 1]) result += 3;
      }
      modules.forEach(function (row: any) { row.forEach(function (m: any) { if (m) dark++; }); });
      let total = n * n;
      result += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
      return result;
    }
    let bestMask = 0, bestPenalty = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      applyMask(mask); drawFormat(mask);
      let p = penalty();
      if (p < bestPenalty) { bestPenalty = p; bestMask = mask; }
      applyMask(mask); // undo (XOR is its own inverse)
    }
    applyMask(bestMask); drawFormat(bestMask);

    return { size: size, version: version, ecc: eccName, mask: bestMask, modules: modules };
  }

  function toSvg(qr: any, opts: any) {
    opts = opts || {};
    let border = opts.border == null ? 4 : opts.border, fg = opts.fg || "#000", bg = opts.bg || "#fff";
    let dim = qr.size + border * 2, d = [];
    for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++)
      if (qr.modules[y][x]) d.push("M" + (x + border) + "," + (y + border) + "h1v1h-1z");
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + dim + " " + dim + '" shape-rendering="crispEdges" role="img" aria-label="Clubcard QR code">' +
      '<rect width="100%" height="100%" fill="' + bg + '"/><path d="' + d.join("") + '" fill="' + fg + '"/></svg>';
  }

  function drawCanvas(ctx: any, qr: any, x: any, y: any, px: any, opts: any) {
    opts = opts || {};
    let border = opts.border == null ? 4 : opts.border, dim = (qr.size + border * 2) * px;
    ctx.fillStyle = opts.bg || "#fff"; ctx.fillRect(x, y, dim, dim);
    ctx.fillStyle = opts.fg || "#000";
    for (let r = 0; r < qr.size; r++) for (let c = 0; c < qr.size; c++)
      if (qr.modules[r][c]) ctx.fillRect(x + (c + border) * px, y + (r + border) * px, px, px);
    return dim;
  }


export function encode(text: string, opts?: { ecc?: 'L' | 'M' | 'Q' | 'H' }): QRMatrix {
  return encodeImpl(text, opts);
}
