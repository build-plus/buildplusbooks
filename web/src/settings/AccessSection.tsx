import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Bot, Copy, User } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { type AccessGrant, accessQuery, changeRole, type InviteResult, invitePerson, renewInvite, revokeGrant } from '../lib/api'
import { shortDate } from '../lib/format'
import { secondaryButton } from '../ui/parts'
import { EmptyState, PromptSuggestion } from '../ui/PromptSuggestion'
import { errorText, inputClass, primaryButton } from './SignInSection'

const ROLES = [
	{ value: 'viewer', label: 'Viewer', detail: 'reads the Books' },
	{ value: 'bookkeeper', label: 'Bookkeeper', detail: 'posts entries and documents' },
	{ value: 'accountant', label: 'Accountant', detail: 'closes periods and changes settings' },
	{ value: 'owner', label: 'Owner', detail: 'also changes the access' },
] as const
type RoleValue = (typeof ROLES)[number]['value']

/**
 * The access to the Books, for an owner: each person and agent with their
 * role, the invites that no one has opened, an invite of a person, a change
 * of a role, a new link for an invite, and a revoke. A change asks for the passkey again when the last check is more
 * than 10 minutes old. Agents get their token from grant_access.
 */
export function AccessSection() {
	const client = useQueryClient()
	const access = useQuery(accessQuery)
	const [invited, setInvited] = useState<InviteResult | null>(null)
	const [revoking, setRevoking] = useState<{ grant: AccessGrant; reason: string } | null>(null)
	const [changingRole, setChangingRole] = useState<{ grant: AccessGrant; role: RoleValue } | null>(null)
	const refresh = () => client.invalidateQueries({ queryKey: accessQuery.queryKey })
	const invite = useMutation({
		mutationFn: invitePerson,
		onSuccess: (result) => {
			setInvited(result)
			void refresh()
		},
	})
	const revoke = useMutation({
		mutationFn: ({ grant, reason }: { grant: AccessGrant; reason: string }) => revokeGrant(grant.id, reason),
		onSuccess: () => {
			setRevoking(null)
			void refresh()
		},
	})
	const shown = (result: InviteResult) => {
		setInvited(result)
		setChangingRole(null)
		void refresh()
	}
	const role = useMutation({ mutationFn: ({ grant, role: next }: { grant: AccessGrant; role: RoleValue }) => changeRole(grant.id, next), onSuccess: shown })
	const renew = useMutation({ mutationFn: (grant: AccessGrant) => renewInvite(grant.id), onSuccess: shown })
	const data = access.data
	const open = data?.grants.filter((grant) => !grant.revokedAt && grant.id !== 'root') ?? []
	const ended = data?.grants.filter((grant) => grant.revokedAt) ?? []
	const inviteOf = (grant: AccessGrant) => data?.invites.find((item) => item.grantId === grant.id)
	// A person whose grant was revoked and who has no grant now can take a new role with no new invite.
	const withoutGrant = [...new Map(ended.filter((grant) => grant.personId && !open.some((held) => held.personId === grant.personId)).map((grant) => [grant.personId, grant])).values()]
	const failed = [invite, revoke, role, renew].find((mutation) => mutation.isError)
	const error = failed ? errorText(failed.error) : null
	const busy = invite.isPending || revoke.isPending || role.isPending || renew.isPending

	return (
		<section aria-labelledby="access-title">
			<div className="flex items-center gap-2">
				<h2 id="access-title" className="text-base font-semibold">Access</h2>
				<PromptSuggestion
					variant="icon"
					context={{ request: 'Review the active access grants in Build Plus Books. Summarize access by role and help me check that each person or agent has the access they need.' }}
				/>
			</div>
			<p className="text-muted-foreground mt-1 text-[13px]">
				Each person and agent works with one grant and its role, and each entry and change names the grant that made it. To change the role of a person, choose it on their row: the Books end the grant and give a new one, and the person signs in again.
			</p>
			{access.isError ? <p className="text-destructive mt-3 text-[13px]">{access.error.message}</p> : null}
			{data && open.length > 0 ? (
				<ul className="mt-4 flex flex-col overflow-hidden rounded-lg border">
					{open.map((grant) => {
						const pending = inviteOf(grant)
						const Icon = grant.kind === 'agent' ? Bot : User
						return (
							<li key={grant.id} className="border-b px-4 py-3 last:border-b-0">
								<div className="flex items-center gap-3">
									<Icon className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
									<div className="min-w-0 flex-1">
										<p className="truncate text-sm font-medium">
											{grant.personName ?? grant.name}
											<span className="text-muted-foreground ml-1.5 text-xs font-normal capitalize">{grant.role}</span>
											{grant.id === data.current.id ? <span className="text-muted-foreground ml-1.5 text-xs font-normal">You</span> : null}
										</p>
										<p className="text-muted-foreground truncate text-xs">
											{grant.kind === 'agent'
												? 'Agent with a token'
												: grant.personId
													? `Signs in${grant.personEmail ? ` · ${grant.personEmail}` : ''}`
													: pending
														? `${pending.expired ? 'Invite expired on' : 'Invite open until'} ${shortDate(pending.expiresAt.slice(0, 10))}${pending.email ? ` · ${pending.email}` : ''}`
														: 'Has a token and no passkey yet'}
											{` · Since ${shortDate(grant.grantedAt.slice(0, 10))}`}
										</p>
									</div>
									{grant.kind === 'person' && (grant.personId || pending) && grant.id !== data.current.id ? (
										<select
											aria-label={`Role of ${grant.personName ?? grant.name}`}
											value={changingRole?.grant.id === grant.id ? changingRole.role : grant.role}
											disabled={busy}
											onChange={(event) => {
												const next = event.target.value as RoleValue
												setRevoking(null)
												setChangingRole(next === grant.role ? null : { grant, role: next })
											}}
											className={inputClass}
										>
											{ROLES.map((item) => (
												<option key={item.value} value={item.value}>
													{item.label}
												</option>
											))}
										</select>
									) : null}
									{pending && !grant.personId ? (
										<button type="button" className={secondaryButton} disabled={busy} title="End this link and make a new one" onClick={() => renew.mutate(grant)}>
											New link
										</button>
									) : null}
									<button type="button" className={secondaryButton} onClick={() => { setChangingRole(null); setRevoking({ grant, reason: '' }) }}>
										Revoke
									</button>
								</div>
								{changingRole?.grant.id === grant.id ? (
									<div className="mt-3 flex flex-wrap items-center gap-2 pl-7 text-[13px]">
										<span className="text-muted-foreground">
											Change {grant.personName ?? grant.name} from {grant.role} to <strong className="text-foreground font-medium">{changingRole.role}</strong>?{' '}
											{grant.personId ? 'Their active sessions will end.' : 'Their earlier invite link will end.'}
										</span>
										<button type="button" className={primaryButton} disabled={busy} onClick={() => role.mutate(changingRole)}>
											Confirm
										</button>
										<button type="button" className={secondaryButton} disabled={busy} onClick={() => setChangingRole(null)}>
											Cancel
										</button>
									</div>
								) : null}
								{revoking?.grant.id === grant.id ? (
									<form
										className="mt-3 flex items-center gap-2 pl-7"
										onSubmit={(event) => {
											event.preventDefault()
											revoke.mutate(revoking)
										}}
									>
										<input
											aria-label="Reason for the revoke"
											placeholder="Reason, kept with the grant"
											autoFocus
											required
											maxLength={2000}
											value={revoking.reason}
											onChange={(event) => setRevoking({ grant, reason: event.target.value })}
											className={`${inputClass} flex-1`}
										/>
										<button type="submit" className={primaryButton} disabled={revoke.isPending}>
											End access
										</button>
										<button type="button" className={secondaryButton} onClick={() => setRevoking(null)}>
											Cancel
										</button>
									</form>
								) : null}
							</li>
						)
					})}
				</ul>
			) : null}
			{data && open.length === 0 ? (
				<EmptyState
					title="No active grants"
					description="Invite a person to sign in with a passkey, or ask your agent to help set up access."
					context={{ request: 'Help me choose a Build Plus Books role for my first person or agent. Ask what they need to do, recommend the least access they need, and walk me through setting up the grant.' }}
				/>
			) : null}
			{data ? <InviteForm pending={invite.isPending} emailCodes={data.emailCodes} people={withoutGrant} onInvite={(input) => invite.mutate(input)} /> : null}
			{invited ? <Invited result={invited} /> : null}
			<p role="status" className="mt-2 min-h-5 text-[13px]">
				{error ? <span className="text-destructive">{error}</span> : null}
			</p>
			{ended.length ? (
				<details className="text-[13px]">
					<summary className="text-muted-foreground cursor-pointer">Ended access ({ended.length})</summary>
					<ul className="mt-2 flex flex-col gap-1.5">
						{ended.map((grant) => (
							<li key={grant.id} className="text-muted-foreground">
								<span className="text-foreground">{grant.personName ?? grant.name}</span>, {grant.role}. Revoked {shortDate(grant.revokedAt!.slice(0, 10))}
								{grant.revokedByName ? ` by ${grant.revokedByName}` : ''}: {grant.revokeReason}
							</li>
						))}
					</ul>
				</details>
			) : null}
		</section>
	)
}

function InviteForm({
	pending,
	emailCodes,
	people,
	onInvite,
}: {
	pending: boolean
	emailCodes: boolean
	people: AccessGrant[]
	onInvite: (input: { name: string; role: RoleValue; email?: string; personId?: string }) => void
}) {
	const [name, setName] = useState('')
	const [email, setEmail] = useState('')
	const [role, setRole] = useState<RoleValue>('viewer')
	const [personId, setPersonId] = useState('')
	const person = people.find((grant) => grant.personId === personId)
	const submit = (event: FormEvent) => {
		event.preventDefault()
		if (person) onInvite({ name: person.personName ?? person.name, role, personId })
		else onInvite({ name: name.trim(), role, ...(email.trim() ? { email: email.trim() } : {}) })
	}
	return (
		<form className="mt-6" onSubmit={submit}>
			<h3 className="text-[13px] font-medium">Invite a person</h3>
			<p className="text-muted-foreground text-[13px]">
				The invite is a link that opens once, for 7 days. The person registers a passkey with it.{emailCodes ? ' With an email address, the Books also send the link.' : ' Send them the link yourself.'}
			</p>
			<div className="mt-2 flex flex-wrap items-center gap-2">
				{people.length ? (
					<select aria-label="Person" value={personId} onChange={(event) => setPersonId(event.target.value)} className={inputClass}>
						<option value="">A new person</option>
						{people.map((grant) => (
							<option key={grant.personId} value={grant.personId!}>
								{grant.personName} (signs in already)
							</option>
						))}
					</select>
				) : null}
				{person ? null : (
					<>
						<input aria-label="Name" placeholder="Name" required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} className={`${inputClass} w-44`} />
						<input aria-label="Email, optional" placeholder="Email, optional" type="email" maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} className={`${inputClass} w-52`} />
					</>
				)}
				<select aria-label="Role" value={role} onChange={(event) => setRole(event.target.value as RoleValue)} className={inputClass}>
					{ROLES.map((item) => (
						<option key={item.value} value={item.value}>
							{item.label}: {item.detail}
						</option>
					))}
				</select>
				<button type="submit" className={primaryButton} disabled={pending}>
					{person ? 'Give the role' : 'Invite'}
				</button>
			</div>
		</form>
	)
}

/** The result of an invite. The link shows here once: the Books keep only its hash. */
function Invited({ result }: { result: InviteResult }) {
	const [copied, setCopied] = useState(false)
	if (!result.invite) {
		return <p className="mt-3 text-[13px]">{result.grant?.personName ?? result.grant?.name} has the role {result.grant?.role} from their next sign-in.</p>
	}
	const link = result.invite.link
	return (
		<div className="bg-muted mt-3 rounded-lg border p-3 text-[13px]">
			<p className="font-medium">
				Invite for {result.grant?.name}. {result.emailed ? 'The Books sent the link by email.' : 'Send this link to them.'} It shows once.
			</p>
			{result.emailError ? <p className="text-destructive mt-1 text-xs">Email was not sent: {result.emailError}</p> : null}
			<div className="mt-2 flex items-center gap-2">
				<input aria-label="Invite link" readOnly value={link} onFocus={(event) => event.target.select()} className={`${inputClass} flex-1 font-mono text-xs`} />
				<button
					type="button"
					className={secondaryButton}
					onClick={() => {
						void navigator.clipboard.writeText(link).then(() => setCopied(true))
					}}
				>
					<Copy className="size-3.5" />
					{copied ? 'Copied' : 'Copy'}
				</button>
			</div>
		</div>
	)
}
