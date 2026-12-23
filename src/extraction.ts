import { activeModel, aiError, classify, recordHealth } from "./ai";
export type Mail = {
  id: string;
  subject: string;
  from: string;
  text: string;
  receivedAt: number;
  url?: string;
};
export type Extracted = {
  code: string;
  service: string;
  source: "ai" | "rules";
};
export function cleanHtml(value: string): string {
  return value
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, s: string) =>
      String.fromCodePoint(
        Math.min(
          0x10ffff,
          s[0].toLowerCase() === "x"
            ? parseInt(s.slice(1), 16)
            : parseInt(s, 10),
        ),
      ),
    )
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
}
export function candidates(mail: Mail): string[] {
  const text = mail.subject + "\n" + mail.text;
  const values = [
    ...text.matchAll(
      /(?<![A-Za-z0-9])(?:\d{4,10}|[A-Z0-9]{4,12}|\d{3}[ -]\d{3})(?![A-Za-z0-9])/g,
    ),
  ].map((m) => m[0]);
  return [...new Set(values)].filter(
    (s) => /\d/.test(s) && (!/^\d+$/.test(s) || s.length <= 10),
  );
}
export function validateExtraction(
  value: unknown,
  mail: Mail,
): Extracted | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (
    v.is_access_code !== true ||
    typeof v.code !== "string" ||
    typeof v.confidence !== "number" ||
    v.confidence < 0.9
  )
    return null;
  const code = v.code.trim();
  if (!candidates(mail).includes(code)) return null;
  const service = mail.from.match(/@([^>\s]+)/)?.[1] ?? "Email";
  return { code, service: service.slice(0, 32), source: "ai" };
}
// Strict fallback for an explicitly labelled code, used only when AI is unavailable.
export function ruleExtraction(mail: Mail): Extracted | null {
  const text = mail.subject + "\n" + mail.text;
  const matches = [
    ...text.matchAll(
      /(?:one[ -]time (?:access |pass)?code|verification code|confirmation code|security code|sign[ -]?in code|login code|access code|toegangscode|verificatiecode|bevestigingscode|beveiligingscode)\s*(?:is|:|=|—|-)?\s*([0-9]{4,10}|[A-Z0-9]{4,12}|\d{3}[ -]\d{3})(?![A-Za-z0-9])/gi,
    ),
  ];
  const codes = [...new Set(matches.map((m) => m[1]))].filter((c) =>
    candidates(mail).includes(c),
  );
  if (codes.length !== 1) return null;
  return {
    code: codes[0],
    service: (mail.from.match(/@([^>\s]+)/)?.[1] ?? "Email").slice(0, 32),
    source: "rules",
  };
}
export type Extraction = {
  code: Extracted | null;
  // Why there is no code, for the activity log.
  note?: string;
  model?: string;
  error?: { message: string; detail: string };
};
export async function extract(mail: Mail, env: Env): Promise<Extraction> {
  if (!candidates(mail).length)
    return { code: null, note: "Nothing in this email looks like a code." };
  const model = await activeModel(env);
  try {
    const answer = await classify(env, model, mail);
    await recordHealth(env, model);
    const code = validateExtraction(answer, mail);
    if (code) return { code, model };
    const v = answer as Record<string, unknown>;
    return {
      code: null,
      model,
      note:
        v.is_access_code !== true
          ? "The model decided this is not a login code."
          : typeof v.code === "string" &&
              candidates(mail).includes(v.code.trim())
            ? `The model was not sure enough (confidence ${v.confidence}).`
            : "The model's code does not appear in the email.",
    };
  } catch (e) {
    const error = aiError(e);
    console.error(
      JSON.stringify({ event: "ai_failed", model, kind: error.kind }),
    );
    await recordHealth(env, model, error);
    const code = ruleExtraction(mail);
    return {
      code,
      model,
      error: { message: error.message, detail: error.detail },
      note: code
        ? "Found by the fixed phrases, because the AI model failed."
        : "The AI model failed and no fixed phrase matched.",
    };
  }
}
