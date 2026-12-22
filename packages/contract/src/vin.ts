const iso3779Vin = /^[0-9A-HJ-NPR-Z]{17}$/;

const assignedLetterValues = new Map<string, number>([
  ["A", 1],
  ["B", 2],
  ["C", 3],
  ["D", 4],
  ["E", 5],
  ["F", 6],
  ["G", 7],
  ["H", 8],
  ["J", 1],
  ["K", 2],
  ["L", 3],
  ["M", 4],
  ["N", 5],
  ["P", 7],
  ["R", 9],
  ["S", 2],
  ["T", 3],
  ["U", 4],
  ["V", 5],
  ["W", 6],
  ["X", 7],
  ["Y", 8],
  ["Z", 9],
]);

const positionWeights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

const checkDigitPosition = 8;

function assignedValue(character: string): number {
  return assignedLetterValues.get(character) ?? Number(character);
}

function usCheckDigit(vin: string): string {
  let sumOfProducts = 0;
  for (const [index, weight] of positionWeights.entries()) {
    sumOfProducts += assignedValue(vin.charAt(index)) * weight;
  }
  const remainder = sumOfProducts % 11;
  return remainder === 10 ? "X" : String(remainder);
}

function normaliseVin(value: string): string {
  return value.replace(/[ -]/g, "").toUpperCase();
}

export function isValidVin(value: string, country: string | undefined): boolean {
  const vin = normaliseVin(value);
  if (!iso3779Vin.test(vin)) return false;
  if (country !== "US") return true;
  return vin.charAt(checkDigitPosition) === usCheckDigit(vin);
}
