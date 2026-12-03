import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api/v1': {
        target: process.env.MADAR_FLOW_DEV_API_ORIGIN || 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
});
