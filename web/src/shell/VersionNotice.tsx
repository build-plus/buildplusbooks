import { useQuery } from '@tanstack/react-query'
import { ArrowUpRight } from 'lucide-react'
import { isNewerVersion, RELEASES, VERSION } from '../../../src/version'

type Release = { version: string; url: string }

const CACHE = 'ledger:latest-release'
const CACHE_HOURS = 12

/**
 * The latest release on GitHub. The browser asks, not the Worker, so the
 * Worker never calls out. The answer stays in browser storage for a few
 * hours, which keeps each viewer far below the rate limit of GitHub.
 */
async function latestRelease(signal: AbortSignal): Promise<Release | null> {
	try {
		const cached = JSON.parse(localStorage.getItem(CACHE) ?? 'null') as { at: number; release: Release | null } | null
		if (cached && Date.now() - cached.at < CACHE_HOURS * 3_600_000) return cached.release
	} catch {
		// A missing or unreadable cache reads the release again.
	}
	const response = await fetch(RELEASES.latest, { headers: { Accept: 'application/vnd.github+json' }, signal })
	const body = response.ok ? ((await response.json()) as { tag_name?: string; html_url?: string }) : null
	const release = body?.tag_name ? { version: body.tag_name.replace(/^v/i, ''), url: body.html_url ?? RELEASES.page } : null
	try {
		localStorage.setItem(CACHE, JSON.stringify({ at: Date.now(), release }))
	} catch {
		// The notice does not depend on browser storage.
	}
	return release
}

/** The version of the Books in the sidebar, and a quiet line when a newer release exists. */
export function VersionNotice() {
	const latest = useQuery({ queryKey: ['latest-release'], queryFn: ({ signal }) => latestRelease(signal), staleTime: Infinity, retry: false })
	const newer = latest.data && isNewerVersion(latest.data.version, VERSION) ? latest.data : null
	return (
		<div className="text-muted-foreground mt-2 text-[11px] leading-4">
			{newer ? (
				<a href={newer.url} target="_blank" rel="noreferrer" className="hover:text-foreground flex items-center gap-1.5">
					<span aria-hidden className="bg-foreground size-1.5 shrink-0 rounded-full" />
					<span>
						A newer version is available: {newer.version}
						<ArrowUpRight className="ml-0.5 inline size-3" />
					</span>
				</a>
			) : null}
			<p className={newer ? 'mt-0.5 pl-3' : undefined}>Version {VERSION}</p>
		</div>
	)
}
