import { bootstrapApplication } from '@angular/platform-browser';
import { provideBrowserGlobalErrorListeners } from '@angular/core';
import { MobileApp } from './app';

// The phone app (Capacitor): only the chat with the agent. Built as its own Angular application ("mobile") from the
// same code as the website; see docs/workflows/mobile-chat-app.md.
bootstrapApplication(MobileApp, { providers: [provideBrowserGlobalErrorListeners()] }).catch((err) => console.error(err));
