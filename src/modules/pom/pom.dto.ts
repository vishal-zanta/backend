import { z } from "zod";

export const pomWebhookSchema = z
  .object({
    grievanceId: z.string().trim().min(1, "grievanceId is required"),
    mobileNumber: z.string().trim().min(1, "mobileNumber is required"),
    callStatus: z.string().trim().min(1, "callStatus is required"),
    dialerResponse: z.union([
      z.string().trim().min(1, "dialerResponse is required"),
      z.number(),
      z.record(z.string(), z.unknown()),
    ]),
  })
  .strict();

export type PomWebhookPayload = z.infer<typeof pomWebhookSchema>;
