import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { accountQuery, type MailInput, mailQuery, type MailProvider, type MailView, saveMail, sendTestMail } from '../lib/api'
import { cn } from '../lib/format'
import { secondaryButton } from '../ui/parts'
import { errorText, inputClass, primaryButton } from './SignInSection'

const PROVIDERS: { value: MailProvider; label: string; detail: string; limits: string[] }[] = [
	{
		value: 'cloudflare',
		label: 'Cloudflare',
		detail: 'Sends from the Cloudflare account of these Books, with no second account and no key.',
		limits: [
			'Needs a domain on Cloudflare DNS, set up for Email Sending in the Cloudflare dashboard. A workers.dev address alone sends no email.',
			'On Workers Free, it sends only to addresses that you verified at Cloudflare. That is enough for an owner alone. Workers Paid sends to anyone: 3,000 emails a month, then a price for each 1,000.',
			'Needs the EMAIL binding on the Worker: deploy with npm run deploy:book and the option --email.',
			'Email Sending of Cloudflare is in beta, and it reports no delivery to the Books: see the Email Service activity log in the Cloudflare dashboard.',
		],
	},
	{
		value: 'resend',
		label: 'Resend',
		detail: 'Sends through your Resend account with an API key.',
		limits: [
			'Works with a domain at any DNS host, verified at Resend, and sends to anyone.',
			'Needs a Resend account and an API key with sending access. The Books keep the key encrypted and never show it again.',
			'A change of the owner token of the Worker makes the saved key unreadable: enter it again after that.',
		],
	},
	{ value: 'off', label: 'Off', detail: 'The Books send no email. People sign in with passkeys, and you send each invite link yourself.', limits: [] },
]

/**
 * How the Books send email, for an owner: the provider, the sender address,
 * the API key of Resend, and a test message. Email carries sign-in codes and
 * invite links. A change asks for the passkey again when the last check is
 * more than 10 minutes old.
 */
export function EmailSection() {
	const mail = useQuery(mailQuery)
	return (
		<section aria-labelledby="email-title">
			<h2 id="email-title" className="text-base font-semibold">Email</h2>
			<p className="text-muted-foreground mt-1 text-detail">
				With email, a person can join and sign in with a code in place of a passkey, and the Books send each invite link. Cloudflare is the default.
			</p>
			{mail.isError ? <p className="text-destructive mt-3 text-detail">{mail.error.message}</p> : null}
			{mail.data ? <EmailForm key={`${mail.data.provider}:${mail.data.from}:${mail.data.resendKey}`} view={mail.data} /> : null}
		</section>
	)
}

function EmailForm({ view }: { view: MailView }) {
	const client = useQueryClient()
	const account = useQuery(accountQuery)
	const [provider, setProvider] = useState<MailProvider>(view.provider)
	const [from, setFrom] = useState(view.from ?? '')
	const [key, setKey] = useState('')
	const save = useMutation({
		mutationFn: (input: MailInput) => saveMail(input),
		onSuccess: (next) => {
			client.setQueryData(mailQuery.queryKey, next)
			// The sign-in and access sections show whether the Books send codes.
			void client.invalidateQueries({ queryKey: ['account'] })
			void client.invalidateQueries({ queryKey: ['access'] })
		},
	})
	const test = useMutation({ mutationFn: sendTestMail })
	const submit = (event: FormEvent) => {
		event.preventDefault()
		save.mutate({ provider, from: from.trim() || null, ...(key.trim() ? { resendKey: key.trim() } : {}) })
	}
	const changed = provider !== view.provider || from.trim() !== (view.from ?? '') || key.trim() !== ''
	const chosen = PROVIDERS.find((item) => item.value === provider)!
	const keyNote = {
		saved: 'A key is saved. Enter a new one to replace it.',
		environment: 'The Worker has a key in RESEND_API_KEY. A key that you save here comes first.',
		unreadable: 'The saved key cannot be read since the owner token changed. Enter it again.',
		none: 'No key is saved.',
	}[view.resendKey]
	const myEmail = account.data?.person.email
	return (
		<form onSubmit={submit}>
			<p className={cn('mt-4 rounded-lg border px-4 py-3 text-detail', view.ready ? 'bg-muted' : 'border-dashed')}>
				{view.provider === 'off'
					? 'Email is off.'
					: view.ready
						? `The Books send email from ${view.from ?? 'the sender of the test run'} through ${view.provider === 'resend' ? 'Resend' : 'Cloudflare'}.`
						: `The Books send no email yet. ${view.problem ?? ''}`}
				{view.source === 'environment' ? ' These values come from the environment of the Worker. A save here replaces them.' : ''}
			</p>
			<div role="radiogroup" aria-labelledby="email-title" className="mt-4 flex flex-col overflow-hidden rounded-lg border">
				{PROVIDERS.map((item) => {
					const checked = provider === item.value
					return (
						<button
							key={item.value}
							type="button"
							role="radio"
							aria-checked={checked}
							onClick={() => setProvider(item.value)}
							className={cn('flex items-start gap-3 border-b px-4 py-3 text-left last:border-b-0', checked ? 'bg-selection' : 'hover:bg-muted')}
						>
							<span className={cn('mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border', checked && 'border-foreground bg-foreground text-card')}>
								{checked ? <Check className="size-3" strokeWidth={3} /> : null}
							</span>
							<span className="min-w-0">
								<span className="block text-sm font-medium">
									{item.label}
									{item.value === 'cloudflare' ? <span className="text-muted-foreground ml-1.5 text-xs font-normal">Default</span> : null}
								</span>
								<span className="text-muted-foreground block text-detail">{item.detail}</span>
							</span>
						</button>
					)
				})}
			</div>
			{chosen.limits.length ? (
				<ul className="text-muted-foreground mt-3 list-disc space-y-1 pl-5 text-detail">
					{chosen.limits.map((limit) => (
						<li key={limit}>{limit}</li>
					))}
					{provider === 'cloudflare' ? <li className={view.binding ? undefined : 'text-destructive'}>{view.binding ? 'This Worker has the EMAIL binding.' : 'This Worker has no EMAIL binding yet.'}</li> : null}
				</ul>
			) : null}
			{provider === 'off' ? null : (
				<div className="mt-4 flex flex-col gap-3">
					<label className="flex flex-col gap-1 text-detail font-medium">
						Sender address
						<input type="email" required maxLength={254} placeholder="books@example.com" value={from} onChange={(event) => setFrom(event.target.value)} className={`${inputClass} w-72 font-normal`} />
					</label>
					{provider === 'resend' ? (
						<label className="flex flex-col gap-1 text-detail font-medium">
							Resend API key
							<input
								type="password"
								autoComplete="off"
								maxLength={200}
								placeholder="re_…"
								required={view.resendKey === 'none' || view.resendKey === 'unreadable'}
								value={key}
								onChange={(event) => setKey(event.target.value)}
								className={`${inputClass} w-72 font-normal`}
							/>
							<span className="text-muted-foreground font-normal">{keyNote}</span>
						</label>
					) : null}
				</div>
			)}
			<div className="mt-4 flex flex-wrap items-center gap-2">
				<button type="submit" className={primaryButton} disabled={save.isPending || !changed}>
					Save
				</button>
				<button
					type="button"
					className={secondaryButton}
					disabled={test.isPending || changed || !view.ready || !myEmail}
					title={!myEmail ? 'Save your own email address under Sign-in first' : changed ? 'Save first' : undefined}
					onClick={() => test.mutate()}
				>
					Send a test to {myEmail ?? 'my address'}
				</button>
			</div>
			<p role="status" className="mt-2 min-h-5 text-detail">
				{save.isError ? (
					<span className="text-destructive">{errorText(save.error)}</span>
				) : test.isError ? (
					<span className="text-destructive">{errorText(test.error)}</span>
				) : test.isSuccess ? (
					<span className="text-muted-foreground">The provider took a test message to {test.data.to}. Check that it arrived.</span>
				) : save.isSuccess ? (
					<span className="text-muted-foreground">Saved.</span>
				) : null}
			</p>
		</form>
	)
}
