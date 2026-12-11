import { z } from "zod";

const environmentSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  PORT: z
    .string()
    .regex(/^\d+$/)
    .default("3000")
    .transform(Number)
    .pipe(z.number().int().min(1).max(65535)),

  HOST: z
    .string()
    .min(1)
    .default("127.0.0.1"),
});

export type Environment = z.infer<
  typeof environmentSchema
>;

export function parseEnvironment(
  input: Record<string, string | undefined>,
): Environment {
  const result = environmentSchema.safeParse(input);

  if (!result.success) {
    const fields = [
      ...new Set(
        result.error.issues.map((issue) =>
          issue.path.join("."),
        ),
      ),
    ];

    throw new Error(
      `Invalid environment configuration: ${fields.join(", ")}`,
    );
  }

  return result.data;
}