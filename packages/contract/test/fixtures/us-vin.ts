export const regulationSource = "https://www.ecfr.gov/current/title-49/section-565.15";

export interface CheckDigitStep {
  position: number;
  character: string;
  assignedValue: number;
  weight: number;
  product: number;
}

export interface CheckDigitComputation {
  vin: string;
  steps: CheckDigitStep[];
  sumOfProducts: number;
  quotient: number;
  remainder: number;
  checkDigit: string;
}

export const validUsVin: CheckDigitComputation = {
  vin: "1G4AH59H45G118341",
  steps: [
    { position: 1, character: "1", assignedValue: 1, weight: 8, product: 8 },
    { position: 2, character: "G", assignedValue: 7, weight: 7, product: 49 },
    { position: 3, character: "4", assignedValue: 4, weight: 6, product: 24 },
    { position: 4, character: "A", assignedValue: 1, weight: 5, product: 5 },
    { position: 5, character: "H", assignedValue: 8, weight: 4, product: 32 },
    { position: 6, character: "5", assignedValue: 5, weight: 3, product: 15 },
    { position: 7, character: "9", assignedValue: 9, weight: 2, product: 18 },
    { position: 8, character: "H", assignedValue: 8, weight: 10, product: 80 },
    { position: 9, character: "4", assignedValue: 4, weight: 0, product: 0 },
    { position: 10, character: "5", assignedValue: 5, weight: 9, product: 45 },
    { position: 11, character: "G", assignedValue: 7, weight: 8, product: 56 },
    { position: 12, character: "1", assignedValue: 1, weight: 7, product: 7 },
    { position: 13, character: "1", assignedValue: 1, weight: 6, product: 6 },
    { position: 14, character: "8", assignedValue: 8, weight: 5, product: 40 },
    { position: 15, character: "3", assignedValue: 3, weight: 4, product: 12 },
    { position: 16, character: "4", assignedValue: 4, weight: 3, product: 12 },
    { position: 17, character: "1", assignedValue: 1, weight: 2, product: 2 },
  ],
  sumOfProducts: 411,
  quotient: 37,
  remainder: 4,
  checkDigit: "4",
};

export const validUsVinWithCheckDigitX: CheckDigitComputation = {
  vin: "1G4AH59HX5G118344",
  steps: [
    { position: 1, character: "1", assignedValue: 1, weight: 8, product: 8 },
    { position: 2, character: "G", assignedValue: 7, weight: 7, product: 49 },
    { position: 3, character: "4", assignedValue: 4, weight: 6, product: 24 },
    { position: 4, character: "A", assignedValue: 1, weight: 5, product: 5 },
    { position: 5, character: "H", assignedValue: 8, weight: 4, product: 32 },
    { position: 6, character: "5", assignedValue: 5, weight: 3, product: 15 },
    { position: 7, character: "9", assignedValue: 9, weight: 2, product: 18 },
    { position: 8, character: "H", assignedValue: 8, weight: 10, product: 80 },
    { position: 9, character: "X", assignedValue: 0, weight: 0, product: 0 },
    { position: 10, character: "5", assignedValue: 5, weight: 9, product: 45 },
    { position: 11, character: "G", assignedValue: 7, weight: 8, product: 56 },
    { position: 12, character: "1", assignedValue: 1, weight: 7, product: 7 },
    { position: 13, character: "1", assignedValue: 1, weight: 6, product: 6 },
    { position: 14, character: "8", assignedValue: 8, weight: 5, product: 40 },
    { position: 15, character: "3", assignedValue: 3, weight: 4, product: 12 },
    { position: 16, character: "4", assignedValue: 4, weight: 3, product: 12 },
    { position: 17, character: "4", assignedValue: 4, weight: 2, product: 8 },
  ],
  sumOfProducts: 417,
  quotient: 37,
  remainder: 10,
  checkDigit: "X",
};

export const usVinWithWrongCheckDigit = "1G4AH59H55G118341";
