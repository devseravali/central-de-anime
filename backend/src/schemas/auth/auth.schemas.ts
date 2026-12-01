import { z } from 'zod';
import { newPasswordSchema } from '../common/password.schema';

export const registerSchema = z.object({
    nome: z.string().trim().min(1),
    email: z.string().trim().email(),
    senha: newPasswordSchema,
});

export const loginSchema = z.object({
    email: z.string().trim().email(),
    senha: z.string().min(1),
});

export const refreshSchema = z.object({
    refreshToken: z.string().min(1).optional(),
}).strict();

export const forgotPasswordSchema = z.object({
    email: z.string().trim().email(),
});

export const resetPasswordSchema = z.object({
    token: z.string().min(1),
    novaSenha: newPasswordSchema,
}).strict();

export const logoutSchema = z.object({
    refreshToken: z.string().optional(),
});

export const verifyEmailSchema = z.object({
    token: z.string().min(1),
}).strict();
