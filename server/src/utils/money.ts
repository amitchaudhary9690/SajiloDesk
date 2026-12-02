interface DecimalValue {
  coefficient: bigint;
  scale: number;
}

function parseDecimal(value: number): DecimalValue {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError('Price must be a finite non-negative number.');
  }

  const match = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(value.toString());
  if (!match) {
    throw new RangeError('Price cannot be converted to currency units.');
  }

  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? 0);
  let coefficient = BigInt(`${match[1]}${fraction}`);
  let scale = fraction.length - exponent;

  if (scale < 0) {
    coefficient *= 10n ** BigInt(-scale);
    scale = 0;
  }

  return { coefficient, scale };
}

function getMinorUnitConversion(value: number): {
  minorUnits: bigint;
  isExact: boolean;
} {
  const { coefficient, scale } = parseDecimal(value);
  if (scale <= 2) {
    return {
      minorUnits: coefficient * 10n ** BigInt(2 - scale),
      isExact: true,
    };
  }

  const divisor = 10n ** BigInt(scale - 2);
  const quotient = coefficient / divisor;
  const remainder = coefficient % divisor;
  return {
    minorUnits: quotient + (remainder * 2n >= divisor ? 1n : 0n),
    isExact: remainder === 0n,
  };
}

export function priceToMinorUnits(value: number): number {
  const { minorUnits } = getMinorUnitConversion(value);
  if (minorUnits > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Price exceeds the supported currency amount.');
  }
  // Currency conversion uses deterministic half-up rounding to the nearest paisa.
  return Number(minorUnits);
}

export function hasAtMostTwoDecimalPlaces(value: number): boolean {
  try {
    const conversion = getMinorUnitConversion(value);
    return conversion.isExact &&
      conversion.minorUnits <= BigInt(Number.MAX_SAFE_INTEGER);
  } catch {
    return false;
  }
}
