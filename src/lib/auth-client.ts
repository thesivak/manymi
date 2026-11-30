"use client";

import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { createAuthClient } from "better-auth/react";

// oauthProviderClient přidá k přihlášení podepsaný OAuth dotaz a po přihlášení
// pokračuje v autorizaci AI asistenta (výběr firmy → souhlas → návrat do asistenta).
export const authClient = createAuthClient({ plugins: [oauthProviderClient()] });
