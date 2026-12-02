import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy } from 'lucide-react'
import { useState } from 'react'
import { mcpSettingsQuery, saveMcpSettings } from '../lib/api'
import { timestamp } from '../lib/format'
import { secondaryButton } from '../ui/parts'
import { errorText, inputClass, primaryButton } from './SignInSection'

export function McpSection({ owner, timeZone }: { owner: boolean; timeZone: string }) {
	const client = useQueryClient()
	const settings = useQuery(mcpSettingsQuery)
	const toggle = useMutation({
		mutationFn: (enabled: boolean) => saveMcpSettings({ enabled }),
		onSuccess: (view) => {
			client.setQueryData(mcpSettingsQuery.queryKey, view)
			setConfirmDisable(false)
		},
	})
	const disconnect = useMutation({
		mutationFn: (id: string) => saveMcpSettings({ disconnect: id }),
		onSuccess: (view) => client.setQueryData(mcpSettingsQuery.queryKey, view),
	})
	const [copyStatus, setCopyStatus] = useState<'copied' | 'failed' | null>(null)
	const [confirmDisable, setConfirmDisable] = useState(false)
	const view = settings.data
	const toggleError = toggle.isError ? errorText(toggle.error) : null
	const disconnectError = disconnect.isError ? errorText(disconnect.error) : null
	const busy = toggle.isPending || disconnect.isPending

	return (
		<>
			<section aria-labelledby="mcp-title">
				<h2 id="mcp-title" className="text-base font-semibold">Connect an MCP client</h2>
				<p className="text-muted-foreground mt-1 text-detail">
					Use this deployment’s MCP endpoint in your client. Sign in to the Books in your browser and approve the connection. The client uses your Books role.
				</p>
				{settings.isPending ? <p role="status" className="text-muted-foreground mt-3 text-detail">Loading MCP settings…</p> : null}
				{settings.isError ? <p role="alert" className="text-destructive mt-3 text-detail">{settings.error.message}</p> : null}
				{view ? (
					<>
						<label htmlFor="mcp-endpoint" className="mt-4 block text-detail font-medium">MCP endpoint</label>
						<div className="mt-1 flex gap-2">
							<input id="mcp-endpoint" readOnly value={view.endpoint} onFocus={(event) => event.target.select()} className={`${inputClass} flex-1 font-mono text-xs`} />
							<button
								type="button"
								className={secondaryButton}
								onClick={async () => {
									try {
										await navigator.clipboard.writeText(view.endpoint)
										setCopyStatus('copied')
									} catch {
										setCopyStatus('failed')
									}
								}}
							>
								{copyStatus === 'copied' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
								{copyStatus === 'copied' ? 'Copied' : 'Copy'}
							</button>
						</div>
						<p role="status" className={copyStatus === 'failed' ? 'text-destructive mt-1 text-xs' : 'sr-only'}>
							{copyStatus === 'copied' ? 'Endpoint copied.' : copyStatus === 'failed' ? 'Select the endpoint to copy it manually.' : null}
						</p>
						<div className="bg-muted mt-4 rounded-lg border px-4 py-3">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<p className="text-detail font-medium">
									{!view.supported ? 'OAuth needs HTTPS (or localhost)' : `OAuth is ${view.enabled ? 'on' : 'off'}`}
								</p>
								{owner && view.supported && !confirmDisable ? (
									<button
										type="button"
										className={secondaryButton}
										disabled={busy}
										onClick={() => (view.enabled ? setConfirmDisable(true) : toggle.mutate(true))}
									>
										{view.enabled ? 'Turn off OAuth' : 'Turn on OAuth'}
									</button>
								) : null}
							</div>
							{owner && view.supported && view.enabled && confirmDisable ? (
								<div className="mt-2 flex flex-wrap items-center gap-2 text-detail">
									<span className="text-muted-foreground">Turn off OAuth and disconnect every active MCP client?</span>
									<button type="button" className={primaryButton} disabled={busy} onClick={() => toggle.mutate(false)}>
										Confirm
									</button>
									<button type="button" className={secondaryButton} disabled={busy} onClick={() => setConfirmDisable(false)}>
										Cancel
									</button>
								</div>
							) : owner && view.supported && view.enabled ? (
								<p className="text-muted-foreground mt-1 text-detail">Turning off OAuth disconnects every OAuth client. People can connect again after you turn it on.</p>
							) : null}
							<p className="text-muted-foreground mt-1 text-detail">Scripts can authenticate with an agent token using <code>Authorization: Bearer &lt;token&gt;</code>.</p>
						</div>
						<p role="status" className="mt-2 min-h-5 text-detail">
							{toggleError ? <span className="text-destructive">{toggleError}</span> : toggle.isSuccess ? (
								<span className="text-muted-foreground">OAuth turned {toggle.data.enabled ? 'on' : 'off'}.</span>
							) : null}
						</p>
						{view.supported && view.enabled ? <ClientSetup endpoint={view.endpoint} /> : null}
					</>
				) : null}
			</section>
			{view ? (
				<section aria-labelledby="mcp-connections-title">
					<h2 id="mcp-connections-title" className="text-base font-semibold">Your OAuth connections</h2>
					{view.connections.length ? (
						<ul className="mt-3 flex flex-col overflow-hidden rounded-lg border">
							{view.connections.map((connection) => (
								<li key={connection.id} className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 last:border-b-0">
									<div className="min-w-0">
										<p className="wrap-anywhere text-sm font-medium">{connection.clientName}</p>
										<p className="text-muted-foreground text-xs">Connected {timestamp(connection.createdAt, timeZone)} · Expires {timestamp(connection.expiresAt, timeZone)}</p>
									</div>
									<button
										type="button"
										className={secondaryButton}
										aria-label={`Disconnect ${connection.clientName}`}
										disabled={busy}
										onClick={() => disconnect.mutate(connection.id)}
									>
										Disconnect
									</button>
								</li>
							))}
						</ul>
					) : <p className="text-muted-foreground mt-1 text-detail">You have no active OAuth connections.</p>}
					<p role="status" className="mt-2 min-h-5 text-detail">
						{disconnectError ? <span className="text-destructive">{disconnectError}</span> : disconnect.isSuccess ? (
							<span className="text-muted-foreground">Disconnected.</span>
						) : null}
					</p>
				</section>
			) : null}
		</>
	)
}

function ClientSetup({ endpoint }: { endpoint: string }) {
	return (
		<dl className="mt-4 grid gap-3 text-detail">
			<div>
				<dt className="font-medium">Codex</dt>
				<dd className="text-muted-foreground">
					<code className="wrap-anywhere">codex mcp add build-plus-books --url {endpoint}</code>
					<p>To sign in again, run <code>codex mcp login build-plus-books</code>.</p>
				</dd>
			</div>
			<div>
				<dt className="font-medium">Claude Code</dt>
				<dd className="text-muted-foreground">
					<code className="wrap-anywhere">claude mcp add --transport http build-plus-books {endpoint}</code>
					<p>Then open <code>/mcp</code> in Claude Code and authenticate.</p>
				</dd>
			</div>
			<div>
				<dt className="font-medium">Claude Desktop</dt>
				<dd className="text-muted-foreground">In Customize → Connectors, add a custom connector using the endpoint. Choose Register automatically for the OAuth client. Claude Desktop needs a publicly reachable HTTPS endpoint.</dd>
			</div>
		</dl>
	)
}
