export const MIN_NEW_PASSWORD_LENGTH = 12;

export const hasMinimumNewPasswordLength = (password: string): boolean =>
  Array.from(password).length >= MIN_NEW_PASSWORD_LENGTH;
