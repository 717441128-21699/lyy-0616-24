const BASE_62_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const DIGIT_INDEX: Record<string, number> = {};
for (let i = 0; i < BASE_62_DIGITS.length; i++) {
  DIGIT_INDEX[BASE_62_DIGITS[i]] = i;
}

const SMALLEST = BASE_62_DIGITS[0];
const LARGEST = BASE_62_DIGITS[BASE_62_DIGITS.length - 1];

function getDigitIndex(d: string): number {
  const idx = DIGIT_INDEX[d];
  if (idx === undefined) {
    throw new Error(`Invalid base62 digit: ${d}`);
  }
  return idx;
}

function midpoint(a: string, b: string): string {
  const zero = SMALLEST;
  const n = Math.max(a.length, b.length);
  let aPadded = a.padEnd(n, zero);
  let bPadded = b.padEnd(n, zero);

  if (aPadded >= bPadded) {
    throw new Error(`a (${a}) must be less than b (${b})`);
  }

  let comparison = 0;
  for (let i = n - 1; i >= 0; i--) {
    const digitA = getDigitIndex(aPadded[i]);
    const digitB = getDigitIndex(bPadded[i]);
    const sum = digitA + digitB + comparison * 62;
    comparison = Math.floor(sum / 2) >= 62 ? 1 : 0;
  }

  const result: string[] = [];
  let carry = 0;
  for (let i = n - 1; i >= 0; i--) {
    const digitA = getDigitIndex(aPadded[i]);
    const digitB = getDigitIndex(bPadded[i]);
    const sum = digitA + digitB + carry * 62;
    result.unshift(BASE_62_DIGITS[Math.floor(sum / 2) % 62]);
    carry = sum % 2;
  }

  if (carry === 1) {
    result.unshift(BASE_62_DIGITS[1]);
  }

  return result.join('');
}

function allocateStart(n: number): string[] {
  const result: string[] = [];
  let name = '';
  for (let i = 0; i < n; i++) {
    name = generateKeyBetween('', name);
    result.push(name);
  }
  return result;
}

function allocateEnd(n: number): string[] {
  const result: string[] = [];
  let name = '';
  for (let i = 0; i < n; i++) {
    name = generateKeyBetween(name, '');
    result.push(name);
  }
  return result;
}

function allocateMiddle(a: string, b: string, n: number): string[] {
  if (n === 0) return [];
  if (n === 1) return [generateKeyBetween(a, b)];

  const result: string[] = [];
  let prev = a;
  for (let i = 0; i < n - 1; i++) {
    const key = generateKeyBetween(prev, b);
    result.push(key);
    prev = key;
  }
  result.push(generateKeyBetween(prev, b));
  return result;
}

export function generateKeyBetween(a: string | null, b: string | null): string {
  const lower = a === null ? '' : a;
  const upper = b === null ? '' : b;

  if (lower !== '' && upper !== '' && lower >= upper) {
    throw new Error(`lower (${lower}) must be less than upper (${upper})`);
  }

  if (lower === '') {
    if (upper === '') {
      return 'a';
    }
    if (upper[0] === SMALLEST) {
      return SMALLEST + midpoint('', upper.slice(1));
    }
    const firstDigitIdx = getDigitIndex(upper[0]) - 1;
    const firstDigit = BASE_62_DIGITS[firstDigitIdx];
    if (firstDigit === SMALLEST) {
      return firstDigit + midpoint('', upper.slice(1));
    }
    return firstDigit;
  }

  if (upper === '') {
    const firstDigitIdx = getDigitIndex(lower[0]) + 1;
    if (firstDigitIdx < BASE_62_DIGITS.length) {
      const d = BASE_62_DIGITS[firstDigitIdx];
      return d;
    }
    return lower[0] + midpoint(lower.slice(1), '');
  }

  if (lower[0] !== upper[0]) {
    const firstDigitIdx = getDigitIndex(lower[0]) + 1;
    const firstDigit = BASE_62_DIGITS[firstDigitIdx];
    if (firstDigit !== upper[0]) {
      return firstDigit;
    }
    return firstDigit + midpoint(lower.slice(1), upper.slice(1));
  }

  return lower[0] + generateKeyBetween(
    lower.length > 1 ? lower.slice(1) : null,
    upper.length > 1 ? upper.slice(1) : null
  );
}

export function generateNKeysBetween(
  a: string | null,
  b: string | null,
  n: number
): string[] {
  if (n === 0) return [];
  if (a === null && b === null) {
    const first = generateKeyBetween(null, null);
    if (n === 1) return [first];
    return [first, ...allocateEnd(n - 1)];
  }
  if (a === null) {
    return allocateStart(n).reverse();
  }
  if (b === null) {
    return allocateEnd(n);
  }
  return allocateMiddle(a, b, n);
}

export function compareOrderKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function validateOrderKey(key: string): boolean {
  if (typeof key !== 'string' || key.length === 0) return false;
  for (const ch of key) {
    if (DIGIT_INDEX[ch] === undefined) return false;
  }
  return true;
}
