import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// The Worker serves the page at /ledger and its files under /ledger/assets.
// `npm run dev:web` serves the app with hot reload and sends the reads and the
// sign-in to `npm run dev` on port 8787.
const worker = 'http://127.0.0.1:8787'
const proxy = { target: worker, headers: { origin: worker } }

export default defineConfig({
	root: fileURLToPath(new URL('.', import.meta.url)),
	plugins: [react(), tailwindcss()],
	build: {
		outDir: fileURLToPath(new URL('../dist/web', import.meta.url)),
		emptyOutDir: true,
		assetsDir: 'ledger/assets',
		rolldownOptions: {
			input: {
				index: fileURLToPath(new URL('index.html', import.meta.url)),
				'scenario-prompts': fileURLToPath(new URL('src/scenario-prompts.tsx', import.meta.url)),
			},
			output: {
				entryFileNames: ({ name }) => name === 'scenario-prompts'
					? 'ledger/assets/scenario-prompts.js'
					: 'ledger/assets/[name]-[hash].js',
			},
		},
	},
	server: {
		proxy: { '/ledger/api': proxy, '/ledger/login': proxy, '/ledger/logout': proxy, '/ledger/scenarios': proxy, '/ledger/assets': proxy },
	},
})
