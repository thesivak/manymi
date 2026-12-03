import { z } from "zod";
import { extractVariableSymbol } from "./czech";

// Prázdná hodnota ponechává API výchozí VS odvozený z čísla dokladu.
export const variableSymbolSchema = z.string().trim().regex(
  /^\d{0,10}$/,
  "Variabilní symbol smí obsahovat pouze číslice, nejvýše 10.",
);

export function hasCustomVariableSymbol(number: string, variableSymbol: string): boolean {
  return variableSymbol !== "" && variableSymbol !== extractVariableSymbol(number);
}

export function sanitizeVariableSymbol(value: string): string {
  return value.replace(/\D/g, "").slice(0, 10);
}
