import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { loadEnv } from 'vite'
import path from 'path'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, path.resolve(__dirname, '..'))
  return {
    plugins: [react()],
    server: {
      port: 4000,
      host: true,
    },
    define: {
      __APP_ENV__: env
    }
  }
})