import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// The Worker serves the page at /ledger and its files under /ledger/assets.
// `npm run dev:web` serves the app with hot reload and sends the reads and the
// writes to `npm run dev` on port 8787. A passkey belongs to one origin, so
// sign in at http://localhost:8787/ledger first: the cookie of localhost also
// reaches this server. A passkey check from this server does not pass.
const worker = 'http://localhost:8787'
const proxy = { target: worker, changeOrigin: true, headers: { origin: worker } }
const root = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
	root,
	plugins: [react(), tailwindcss()],
	build: {
		outDir: fileURLToPath(new URL('../dist/web', import.meta.url)),
		emptyOutDir: true,
		assetsDir: 'ledger/assets',
		rolldownOptions: {
			// Worker-rendered pages refer to their script by a stable path.
			input: {
				index: root + 'index.html',
				auth: root + 'src/auth/auth.ts',
			},
			output: {
				entryFileNames: ({ name }) => name === 'auth'
					? 'ledger/assets/[name].js'
					: 'ledger/assets/[name]-[hash].js',
				codeSplitting: {
					groups: [
						{ name: 'react-vendor', test: /node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/ },
						{ name: 'ui-vendor', test: /node_modules[\\/](@base-ui|lucide-react|react-resizable-panels|@floating-ui)[\\/]/ },
						{ name: 'data-vendor', test: /node_modules[\\/](@tanstack|zod)[\\/]/ },
					],
				},
			},
		},
	},
	server: {
		proxy: {
			...Object.fromEntries(['api', 'auth', 'login', 'logout', 'setup', 'enroll', 'invite', 'scenarios.md', 'assets'].map((path) => ['/ledger/' + path, proxy])),
			'/documents': proxy,
		},
	},
})
