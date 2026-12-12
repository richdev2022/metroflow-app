import { Check, X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Client-side mirror of the backend password policy
 * (metroflow-backend `server/services/auth.ts` validatePasswordPolicy):
 *   - minimum 8 characters
 *   - at least one letter AND one digit
 *   - not on the common-password denylist
 * The symbol rule shown in Register is aspirational there (backend does not
 * require it); here we surface exactly what the backend enforces so the hint
 * never asks for more than the API will accept.
 */
const COMMON_PASSWORDS = new Set([
  "12345678", "123456789", "1234567890", "password", "password1", "password12",
  "password123", "passw0rd", "qwerty123", "qwertyui", "11111111", "00000000",
  "12121212", "12341234", "12345678a", "abcd1234", "abcd12345", "iloveyou1",
  "metricorex", "metricorex1", "admin1234", "letmein12", "welcome1", "welcome12",
]);

export interface PasswordPolicyResult {
  lengthOk: boolean;
  letterAndNumberOk: boolean;
  notCommonOk: boolean;
  ok: boolean;
  /** First failing rule as a human sentence — mirrors the backend errors. */
  error?: string;
}

export function checkPasswordPolicy(password: string): PasswordPolicyResult {
  const lengthOk = typeof password === "string" && password.length >= 8;
  const letterAndNumberOk = /[a-zA-Z]/.test(password) && /[0-9]/.test(password);
  const notCommonOk = !COMMON_PASSWORDS.has(String(password).toLowerCase());
  const ok = lengthOk && letterAndNumberOk && notCommonOk;
  let error: string | undefined;
  if (!lengthOk) error = "Password must be at least 8 characters long";
  else if (!letterAndNumberOk) error = "Password must contain at least one letter and one number";
  else if (!notCommonOk) error = "This password is too common. Please choose a stronger one";
  return { lengthOk, letterAndNumberOk, notCommonOk, ok, error };
}

/** Live checklist rendered under the password field while the user types. */
export function PasswordPolicyChecklist({
  password,
  className,
}: {
  password: string;
  className?: string;
}) {
  const rules = [
    { ok: password.length >= 8, label: "At least 8 characters" },
    { ok: /[a-zA-Z]/.test(password) && /[0-9]/.test(password), label: "Contains letters and numbers" },
    { ok: password.length > 0 && !COMMON_PASSWORDS.has(password.toLowerCase()), label: "Not a common password" },
  ];
  if (!password) return null;
  return (
    <ul className={cn("space-y-1 text-xs mt-2", className)}>
      {rules.map((rule) => (
        <li
          key={rule.label}
          className={cn(
            "flex items-center gap-1.5 transition-colors",
            rule.ok ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
          )}
        >
          {rule.ok ? (
            <Check className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <X className="h-3.5 w-3.5 shrink-0" />
          )}
          {rule.label}
        </li>
      ))}
    </ul>
  );
}
