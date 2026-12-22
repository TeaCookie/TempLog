const smallNumbers: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};

const tens: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

function parseInteger(words: string[]): number | null {
  if (words.length === 1) {
    if (Object.hasOwn(smallNumbers, words[0])) return smallNumbers[words[0]];
    if (Object.hasOwn(tens, words[0])) return tens[words[0]];
    return null;
  }

  if (words.length === 2 && Object.hasOwn(tens, words[0])) {
    const ones = smallNumbers[words[1]];
    if (ones !== undefined && ones > 0 && ones < 10) {
      return tens[words[0]] + ones;
    }
  }

  return null;
}

function parseDigit(word: string): number | null {
  if (!Object.hasOwn(smallNumbers, word)) return null;
  const value = smallNumbers[word];
  return value !== undefined && value < 10 ? value : null;
}

/**
 * Convert a recognized spoken number to a temperature. `negativeOn` is the
 * recorder's sign toggle; an explicit spoken sign overrides it for this value.
 * Invalid or incomplete phrases return `null` so callers can ignore them.
 */
export function parseReading(spoken: string, negativeOn = true): number | null {
  const normalized = spoken.trim().toLowerCase();
  if (!normalized || !/^[a-z]+(?:\s+[a-z]+)*$/.test(normalized)) return null;

  const words = normalized.split(/\s+/);
  let negative = negativeOn;

  if (words[0] === 'negative' || words[0] === 'positive') {
    negative = words[0] === 'negative';
    words.shift();
  }

  if (words.length === 0 || words.includes('negative') || words.includes('positive')) {
    return null;
  }

  const pointIndex = words.indexOf('point');
  let value: number;

  if (pointIndex !== -1) {
    if (pointIndex !== words.length - 2) return null;
    const whole = parseInteger(words.slice(0, pointIndex));
    const fraction = parseDigit(words[pointIndex + 1]);
    if (whole === null || fraction === null) return null;
    value = whole + fraction / 10;
  } else {
    const whole = parseInteger(words);
    if (whole !== null) {
      value = whole;
    } else {
      // Shorthand without "point": a whole-number prefix (one or two
      // words, per parseInteger) followed by a single fraction digit,
      // e.g. "sixteen four" or "twenty one five". Longer prefixes never
      // parse as integers, so trailing extra words still reject.
      const leading = parseInteger(words.slice(0, -1));
      const fraction = parseDigit(words[words.length - 1]);
      if (leading === null || fraction === null) return null;
      value = leading + fraction / 10;
    }
  }

  return negative ? -value : value;
}
