import { version } from '../package.json'

/**
 * The version of this deployment: the version in package.json when it was
 * built. Each GitHub Release of the repository names a version with its tag,
 * such as v0.2.0. The Worker itself never calls out to compare them: the
 * browser app and the agent do, with the addresses below.
 */
export const VERSION = version

export const RELEASES = {
	/** The page of the releases, for people. */
	page: 'https://github.com/build-plus/buildplusbooks/releases',
	/** The latest release as JSON. Its tag_name is the latest version, and html_url is its page. */
	latest: 'https://api.github.com/repos/build-plus/buildplusbooks/releases/latest',
}

/** Whether `candidate`, such as v0.2.0, is a later version than `current`, such as 0.1.0. */
export function isNewerVersion(candidate: string, current: string) {
	const parts = (value: string) => value.replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0)
	const [a, b] = [parts(candidate), parts(current)]
	for (let index = 0; index < 3; index++) {
		if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0)
	}
	return false
}
