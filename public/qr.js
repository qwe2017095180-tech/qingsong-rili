// QR Model 2, byte mode, level L. Version, data codewords, RS blocks, parity per block, alignment centers.
(function (root) {
  const layouts = [
    [6, 136, 2, 18, [6, 34]],
    [9, 232, 2, 30, [6, 26, 46]],
    [11, 324, 4, 20, [6, 30, 54]],
    [16, 589, 6, 24, [6, 26, 50, 74]],
  ];

  function multiply(a, b) {
    let p = 0;
    while (b) {
      if (b & 1) p ^= a;
      b >>= 1;
      a = (a << 1) ^ (a & 128 ? 0x11d : 0);
    }
    return p;
  }

  function encode(bytes, [version, capacity, blocks, parity]) {
    const bits = [];
    function append(n, width) {
      for (let i = width - 1; i >= 0; i--) bits.push(n >> i & 1);
    }
    append(4, 4);
    append(bytes.length, version < 10 ? 8 : 16);
    for (const b of bytes) append(b, 8);
    append(0, 4);
    for (let i = 0; bits.length < capacity * 8; i++) append(i % 2 ? 17 : 236, 8);
    const data = Array.from({ length: capacity }, (_, i) =>
      bits.slice(i * 8, i * 8 + 8).reduce((v, bit) => v * 2 + bit, 0));

    let generator = [1];
    for (let i = 0, a = 1; i < parity; i++, a = multiply(a, 2)) {
      generator = [...generator, 0].map((c, j) => c ^ multiply(generator[j - 1] || 0, a));
    }
    const parts = [], checks = [];
    for (let i = 0; i < blocks; i++) {
      const block = data.splice(0, Math.floor(capacity / blocks) + Number(i >= blocks - capacity % blocks));
      const rem = Array(parity).fill(0);
      for (const b of block) {
        const lead = rem.shift() ^ b;
        rem.push(0);
        for (let k = 0; k < parity; k++) rem[k] ^= multiply(lead, generator[k + 1]);
      }
      parts.push(block);
      checks.push(rem);
    }
    bits.length = 0;
    for (const group of [parts, checks]) {
      for (let i = 0; i < group.at(-1).length; i++) {
        for (const block of group) if (i < block.length) append(block[i], 8);
      }
    }
    return bits;
  }

  function matrix(text) {
    const bytes = new TextEncoder().encode(text);
    const layout = layouts.find(([v, n]) => bytes.length <= n - (v < 10 ? 2 : 3));
    if (!layout) throw Error('配对口令过长');
    const [v, , , , centers] = layout;
    const bits = encode(bytes, layout);
    const size = 17 + 4 * v;
    const grid = Array.from({ length: size }, () => Array(size).fill(null));
    function pattern(x, y, radius) {
      for (let i = -radius; i <= radius; i++) for (let j = -radius; j <= radius; j++) {
        const r = Math.max(Math.abs(i), Math.abs(j));
        if (grid[y + i]?.[x + j] !== undefined) grid[y + i][x + j] = radius === 4 ? r !== 2 && r !== 4 : r !== 1;
      }
    }
    for (let i = 0; i < size; i++) grid[i][6] = grid[6][i] = i % 2 === 0;
    pattern(3, 3, 4);
    pattern(size - 4, 3, 4);
    pattern(3, size - 4, 4);
    for (const x of centers) for (const y of centers) {
      if ((x === 6 && (y === 6 || y === size - 7)) || (x === size - 7 && y === 6)) continue;
      pattern(x, y, 2);
    }
    if (v >= 7) {
      let remainder = v;
      for (let k = 0; k < 12; k++) remainder = (remainder << 1) ^ (remainder & 2048 ? 0x1f25 : 0);
      for (let k = 0; k < 18; k++) {
        const x = size - 11 + k % 3, y = Math.floor(k / 3);
        grid[x][y] = grid[y][x] = !!(((v << 12) | remainder) & (1 << k));
      }
    }
    // BCH format bits for level L and mask 0.
    for (let i = 0; i < 15; i++) {
      const bit = !!(0x77c4 & (1 << i));
      if (i < 8) {
        grid[i < 6 ? i : i + 1][8] = bit;
        grid[8][size - 1 - i] = bit;
      } else {
        grid[8][i === 8 ? 7 : 14 - i] = bit;
        grid[size - 15 + i][8] = bit;
      }
    }
    grid[size - 8][8] = true;
    let index = 0, up = true;
    for (let right = size - 1; right > 0; right -= 2, up = !up) {
      if (right === 6) right--;
      for (let i = 0; i < size; i++) {
        const y = up ? size - 1 - i : i;
        for (let x = right; x >= right - 1; x--) {
          if (grid[y][x] === null) grid[y][x] = !!bits[index++] !== ((x + y) % 2 === 0);
        }
      }
    }
    return grid;
  }

  function svg(text) {
    const rows = matrix(text);
    const n = rows.length + 8;
    let d = '';
    rows.forEach((row, y) => row.forEach((dark, x) => {
      if (dark) d += 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z';
    }));
    return '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="手机配对二维码" shape-rendering="crispEdges" viewBox="0 0 ' +
      n + ' ' + n + '"><rect width="100%" height="100%" fill="white"/><path fill="black" d="' + d + '"/></svg>';
  }
  if (typeof module === 'object') module.exports = { matrix, svg };
  else root.QR = { matrix, svg };
})(globalThis);
