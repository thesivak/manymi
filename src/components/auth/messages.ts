const MESSAGES: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "Nesprávný e-mail nebo heslo.",
  EMAIL_NOT_VERIFIED:
    "E-mail zatím není ověřený. Poslali jsme vám nový ověřovací odkaz — zkontrolujte schránku.",
  USER_ALREADY_EXISTS: "Účet s tímto e-mailem už existuje. Zkuste se přihlásit.",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "Účet s tímto e-mailem už existuje. Zkuste se přihlásit.",
  PASSWORD_TOO_SHORT: "Heslo musí mít alespoň 10 znaků.",
  PASSWORD_TOO_LONG: "Heslo je příliš dlouhé.",
  INVALID_TOKEN: "Odkaz je neplatný nebo vypršel. Požádejte o nový.",
  INVALID_EMAIL: "Zadejte platný e-mail.",
};

export function authErrorMessage(
  error: { code?: string; message?: string; status?: number } | null | undefined,
): string {
  if (!error) return "Něco se nepovedlo. Zkuste to prosím znovu.";
  if (error.status === 429) return "Příliš mnoho pokusů. Zkuste to prosím za minutu.";
  if (error.code && MESSAGES[error.code]) return MESSAGES[error.code];
  return error.message || "Něco se nepovedlo. Zkuste to prosím znovu.";
}
