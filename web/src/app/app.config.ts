import { ApplicationConfig, ErrorHandler, provideBrowserGlobalErrorListeners } from '@angular/core';
import { ScreenErrors } from './core/errors';
import { provideRouter } from '@angular/router';

// The router only owns the address. Every address is matched here and turned into a screen by the shell's Tabs (shell/routes.ts).
export const appConfig: ApplicationConfig = {
  providers: [provideBrowserGlobalErrorListeners(), { provide: ErrorHandler, useClass: ScreenErrors }, provideRouter([{ path: '**', children: [] }])],
};
