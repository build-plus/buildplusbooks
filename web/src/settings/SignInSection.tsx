import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { accountQuery, addPasskey, type AccountView, removePasskey, renamePasskey, saveEmail, signOutEverywhere } from '../lib/api'
import { useBooks } from '../lib/books'
import { cn, plural, timestamp } from '../lib/format'
import { secondaryButton } from '../ui/parts'
import { PromptSuggestion } from '../ui/PromptSuggestion'

export const inputClass = 'bg-card h-8 min-w-0 rounded-md border border-input px-2.5 text-[13px]'
export const primaryButton = 'bg-foreground text-card inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium disabled:opacity-50'

/** A person who closes the passkey prompt of the browser sees no error. */
export function errorText(error: unknown) {
	if (error instanceof Error && ['NotAllowedError', 'AbortError'].includes(error.name)) return null
	return error instanceof Error ? error.message : 'The Ledger could not save this. Try again.'
}

/**
 * The sign-in of the person: their passkeys, the email address that takes
 * sign-in codes, and their open sessions. A change asks for the passkey again
 * when the last check is more than 10 minutes old.
 */
export function SignInSection() {
	const books = useBooks()
	const client = useQueryClient()
	const account = useQuery(accountQuery)
	const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
	const change = useMutation({
		mutationFn: (work: () => Promise<AccountView>) => work(),
		onSuccess: (view) => {
			client.setQueryData(accountQuery.queryKey, (current) => (current ? { ...current, ...view } : current))
			setRenaming(null)
		},
	})
	const signOut = useMutation({ mutationFn: signOutEverywhere, onSuccess: () => window.location.assign('/ledger') })
	const data = account.data
	const error = change.isError ? errorText(change.error) : signOut.isError ? errorText(signOut.error) : null

	return (
		<section aria-labelledby="sign-in-title">
			<div className="flex items-center gap-2">
				<h2 id="sign-in-title" className="text-base font-semibold">Sign-in</h2>
				<PromptSuggestion
					variant="icon"
					context={{ request: 'Explain how passkeys and email sign-in work in Build Plus Books. Walk me through adding a passkey on another device so I can sign in there.' }}
				/>
			</div>
			<p className="text-muted-foreground mt-1 text-[13px]">
				{data
					? `${data.person.name} signs in with ${data.passkeys.length ? 'a passkey' : 'a code by email'}, and works with the role ${data.grant.role}.`
					: 'You sign in with a passkey, or with a code by email.'}{' '}
				A passkey works on this address of the Books only. Add one on each device you use.
			</p>
			{account.isError ? <p className="text-destructive mt-3 text-[13px]">{account.error.message}</p> : null}
			{data ? (
				<>
					{data.passkeys.length === 0 ? (
						<p className="bg-muted mt-4 rounded-lg border px-4 py-3 text-[13px]">
							You have no passkey yet. A passkey signs you in with no email, and a change of the access to the Books needs one. You can add one in the first 10 minutes after
							you sign in with a code.
						</p>
					) : null}
					<ul className={cn('mt-4 flex-col overflow-hidden rounded-lg border', data.passkeys.length ? 'flex' : 'hidden')}>
						{data.passkeys.map((passkey) => (
							<li key={passkey.id} className="flex items-center gap-3 border-b px-4 py-3 last:border-b-0">
								<KeyRound className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
								{renaming?.id === passkey.id ? (
									<form
										className="flex min-w-0 flex-1 items-center gap-2"
										onSubmit={(event) => {
											event.preventDefault()
											change.mutate(() => renamePasskey(passkey.id, renaming.name))
										}}
									>
										<input
											aria-label="Name of the passkey"
											autoFocus
											required
											maxLength={200}
											value={renaming.name}
											onChange={(event) => setRenaming({ id: passkey.id, name: event.target.value })}
											className={`${inputClass} flex-1`}
										/>
										<button type="submit" className={primaryButton} disabled={change.isPending}>
											Save
										</button>
										<button type="button" className={secondaryButton} onClick={() => setRenaming(null)}>
											Cancel
										</button>
									</form>
								) : (
									<>
										<div className="min-w-0 flex-1">
											<p className="truncate text-sm font-medium">{passkey.name}</p>
											<p className="text-muted-foreground truncate text-xs">
												Added {timestamp(passkey.createdAt, books.books.timeZone)}
												{passkey.lastUsedAt ? ` · Last used ${timestamp(passkey.lastUsedAt, books.books.timeZone)}` : ''}
												{passkey.backedUp ? ' · Synced' : ' · On one device'}
											</p>
										</div>
										<button type="button" className={secondaryButton} onClick={() => setRenaming({ id: passkey.id, name: passkey.name })}>
											Rename
										</button>
										<button
											type="button"
											className={secondaryButton}
											disabled={change.isPending || data.passkeys.length < 2}
											title={data.passkeys.length < 2 ? 'Add another passkey first' : undefined}
											onClick={() => change.mutate(() => removePasskey(passkey.id))}
										>
											Remove
										</button>
									</>
								)}
							</li>
						))}
					</ul>
					<div className="mt-3 flex flex-wrap items-center gap-2">
						<button type="button" className={primaryButton} disabled={change.isPending} onClick={() => change.mutate(addPasskey)}>
							Add a passkey
						</button>
						<button type="button" className={secondaryButton} disabled={signOut.isPending} onClick={() => signOut.mutate()}>
							Sign out everywhere
						</button>
						<span className="text-muted-foreground text-xs">{plural(data.sessions, 'open session')}</span>
					</div>
					<EmailForm
						key={data.person.email ?? ''}
						email={data.person.email}
						codes={data.emailCodes}
						pending={change.isPending}
						onSave={(email) => change.mutate(() => saveEmail(email))}
					/>
				</>
			) : null}
			<p role="status" className="mt-2 min-h-5 text-[13px]">
				{error ? <span className="text-destructive">{error}</span> : change.isSuccess ? <span className="text-muted-foreground">Saved.</span> : null}
			</p>
		</section>
	)
}

function EmailForm({ email, codes, pending, onSave }: { email: string | null; codes: boolean; pending: boolean; onSave: (email: string | null) => void }) {
	const [value, setValue] = useState(email ?? '')
	const submit = (event: FormEvent) => {
		event.preventDefault()
		onSave(value.trim() || null)
	}
	return (
		<form className="mt-6" onSubmit={submit}>
			<label htmlFor="account-email" className="text-[13px] font-medium">
				Email
			</label>
			<p className="text-muted-foreground text-[13px]">
				{codes
					? 'A code sent to this address signs you in on a device with no passkey yet. Leave it empty to sign in with passkeys only.'
					: 'These Books send no email, so sign-in uses passkeys only. The address is kept for when the owner sets a sender.'}
			</p>
			<div className="mt-2 flex items-center gap-2">
				<input id="account-email" type="email" maxLength={254} autoComplete="email" value={value} onChange={(event) => setValue(event.target.value)} className={`${inputClass} w-72`} />
				<button type="submit" className={secondaryButton} disabled={pending || value.trim() === (email ?? '')}>
					Save
				</button>
			</div>
		</form>
	)
}
