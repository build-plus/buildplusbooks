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
			// The app, and the script of the sign-in pages that the Worker renders. That page
			// names its script, so the script keeps one name: /ledger/assets/auth.js.
			input: { index: root + 'index.html', auth: root + 'src/auth/auth.ts' },
			output: {
				entryFileNames: (chunk) => (chunk.name === 'auth' ? 'ledger/assets/auth.js' : 'ledger/assets/[name]-[hash].js'),
			},
		},
	},
	server: {
		proxy: {
			...Object.fromEntries(['api', 'auth', 'login', 'logout', 'setup', 'enroll', 'invite', 'scenarios'].map((path) => ['/ledger/' + path, proxy])),
			'/documents': proxy,
		},
	},
})
