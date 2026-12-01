import { z } from 'zod';
import { newPasswordSchema } from '../common/password.schema';

export const updateProfileSchema = z
	.object({
		nome: z.string().trim().min(1).optional(),
		email: z.string().trim().email().optional(),
		senha: newPasswordSchema.optional(),
		avatar: z.string().trim().url().nullable().optional(),
	})
	.strict();