import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { mcpBridge } from './mcp-local/bridge-plugin.ts'

export default defineConfig({
  // mcpBridge: dev server only — lets a terminal LLM author the open canvas (mcp-local/)
  plugins: [react(), tailwindcss(), mcpBridge()],
})
