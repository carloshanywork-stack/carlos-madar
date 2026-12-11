import React from 'react';
import { createRoot } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import App from './App.jsx';
import { installChunkRecovery } from './lib/chunk-recovery.js';
import './styles/tokens.css';
import './styles/base.css';
import './styles/auth.css';
import './styles/refinements.css';
import './styles/workspace.css';
import './styles/app-redesign.css';

installChunkRecovery(window);

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

if (typeof window !== 'undefined' && window.madarDesktop && 'serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then((registrations) => {
    for (const registration of registrations) {
      registration.unregister().catch(() => {});
    }
  }).catch(() => {});
} else if (import.meta.env.PROD && 'serviceWorker' in navigator && !Capacitor.isNativePlatform()) {
  window.addEventListener('load', () => {
    let refreshing = false;
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    });
    navigator.serviceWorker.register(`/sw.js?v=${encodeURIComponent(__MADAR_BUILD_VERSION__)}`, { scope: '/' }).catch((error) => {
      console.warn('MADAR offline shell could not be installed:', error);
    });
  }, { once: true });
}
