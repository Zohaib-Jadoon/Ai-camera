import { ValidationPipeOptions } from '@nestjs/common';

/** Shared ValidationPipe configuration enforcing strict explicit types (no implicit coercion). */
export const APP_VALIDATION_PIPE_OPTIONS: ValidationPipeOptions = {
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
};
