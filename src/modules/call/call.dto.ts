import { z } from 'zod';

export const cceScorecardQuerySchema = z.object({
  period: z.enum(['daily', 'weekly', 'monthly']).default('daily'),
  callType: z.enum(['All', 'Inbound', 'Outbound']).default('All'),
  agentId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid agent ObjectId').optional(),
  recentCallsLimit: z.coerce.number().min(1).max(20).default(4),
});

export type CceScorecardQuery = z.infer<typeof cceScorecardQuerySchema>;
