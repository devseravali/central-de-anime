import { z } from 'zod';

export const MIN_NEW_PASSWORD_LENGTH = 12;
export const newPasswordSchema = z.string().refine(
  password => Array.from(password).length >= MIN_NEW_PASSWORD_LENGTH,
  { message: `A senha deve ter pelo menos ${MIN_NEW_PASSWORD_LENGTH} caracteres.` },
);
