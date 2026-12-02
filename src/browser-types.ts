/**
 * The JSON that the Ledger in the browser reads from /ledger/api.
 * The Worker and the browser app share these types. Amounts are signed
 * integer strings in minor units, with debits positive, as in the MCP tools.
 */

export type AccountClass = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'

export type BrowserConfig = {
	books: {
		name: string
		currency: string
		currencyScale: number
		timeZone: string
		fiscalYearStartMonth: number
		receivableAccountId: string | null
		payableAccountId: string | null
		taxPayableAccountId: string | null
		customerCreditAccountId: string | null
		/** When the coding of a posted entry can change: never, after the closed-through date, or in any period. */
		postedCoding: 'fixed' | 'open_periods' | 'any_period'
		/** The basis the owner files taxes on, or null when unknown. Reports use accrual unless the reader chooses cash. */
		reportBasis: 'accrual' | 'cash' | null
		/** Whether a person can send product feedback to buildplusbooks.com. Off by default, and only an owner changes it. */
		productFeedback: boolean
	} | null
	/** The current day of the Books in their time zone: YYYY-MM-DD. */
	today: string
	closedThrough: string | null
	accounts: { id: string; name: string; classification: AccountClass; normalBalance: 'debit' | 'credit'; description: string | null }[]
	dimensions: { id: string; name: string }[]
	/** Whether the Books store documents, and the largest file that an upload takes. */
	documents: { stored: boolean; maxUploadBytes: number }
	/** The name of the grant of the person who signed in. */
	viewer: string
	/** The role of that grant. An accountant or an owner changes the settings, and an owner changes the access. */
	role: 'viewer' | 'bookkeeper' | 'accountant' | 'owner'
}

export type DocumentKind = 'statement_csv' | 'statement_pdf' | 'receipt' | 'source' | 'export'
export type DocumentLinkType = 'statement_file' | 'statement_balance' | 'statement_row' | 'reconciliation' | 'journal_entry' | 'invoice' | 'bill' | 'export'

/** A stored file as a record shows it, with the link that ties it to the record. */
export type RecordDocument = {
	id: string
	kind: DocumentKind
	fileName: string
	contentType: string
	size: number
	sha256: string
	storedAt: string
	purged: boolean
	link: { type: DocumentLinkType; id: string }
}

/** A stored file with each record that it supports. */
export type StoredDocument = {
	id: string
	sha256: string
	size: number
	kind: DocumentKind
	contentType: string
	fileName: string
	storedAt: string
	storedBy: { id: string; name: string | null }
	retainUntil: string
	hold: boolean
	purged: { at: string; by: string | null; reason: string | null } | null
	links: { type: DocumentLinkType; id: string; label: string | null; linkedAt: string; linkedBy: string | null }[]
}

export type DocumentPage = { documents: StoredDocument[]; nextCursor: string | null }

/** An upload that a person or an agent asked for, with how far it has come. */
export type UploadState = {
	id: string
	kind: DocumentKind
	fileName: string
	contentType: string
	size: number
	status: 'waiting' | 'receiving' | 'stored' | 'failed' | 'expired'
	bytesReceived: number
	documentId: string | null
	failure: string | null
	createdAt: string
	expiresAt: string
	finishedAt: string | null
	requestedBy: { id: string; name: string | null }
}

/** What the Worker answers to a request for an upload: where to send the file, or the document that the Books already hold. */
export type UploadTicket =
	| { stored: true; document: StoredDocument }
	| { stored: false; uploadId: string; method: 'PUT'; uploadUrl: string; headers: Record<string, string>; expiresAt: string }

/** An export of a closed period that the Books store, or its build. */
export type StoredExportRow = {
	id: string
	kind: 'csv' | 'year_end'
	fileName: string
	status: 'building' | 'stored' | 'failed'
	parameters: Record<string, unknown>
	close: { id: string; periodEnd: string; reopenedAt: string | null }
	journalLines: number
	rowsWritten: number
	expectedRows: number | null
	document: { id: string; sha256: string | null; size: number | null; purged: boolean } | null
	failure: string | null
	startedAt: string
	startedBy: { id: string; name: string | null }
	finishedAt: string | null
}

/** What a Journal Entry or a Journal Line came from, with a label to show. */
export type DocumentRef =
	| { kind: 'invoice'; id: string; label: string | null }
	| { kind: 'bill'; id: string; label: string | null }
	| { kind: 'entry'; id: string; label: string | null }
	/** The entry that a corrective entry moves an amount of. The label is its entry number. */
	| { kind: 'reclass'; id: string; label: string | null }
	| { kind: 'contact'; id: string; label: string | null }
	| { kind: 'bank'; id: string; label: null }
	| { kind: 'other'; id: string; type: string; label: null }

export type LedgerRow = {
	id: string
	sequence: number
	postingDate: string
	eventDate: string | null
	memo: string | null
	contactId: string | null
	contactName: string | null
	document: DocumentRef | null
	reversesEntryId: string | null
	reversedByEntryId: string | null
	/** The Journal: the debits and credits of the entry. An account: its debits and credits on the account. */
	debit: string
	credit: string
	/** The accounts of the debit lines and of the credit lines, in line order. */
	debitAccounts: string[]
	creditAccounts: string[]
	lineCount: number
	/** The values of each dimension on the lines of the row, each once. */
	coding: Record<string, string[]>
	/** An account view with no search: the balance of the account after the entry, in its normal direction. */
	balance: string | null
}

export type LedgerPage = { rows: LedgerRow[]; nextCursor: string | null }

export type LedgerSummary = {
	count: number
	debit: string
	credit: string
	/** An account view: its balance before the first day and after the last day, in its normal direction. */
	openingBalance: string | null
	closingBalance: string | null
	/** The latest posting date of the view with no dates, for an empty range. */
	latest: string | null
}

export type EntryDetail = {
	id: string
	sequence: number
	postingDate: string
	eventDate: string | null
	memo: string | null
	recordedAt: string
	contactId: string | null
	contactName: string | null
	reversesEntryId: string | null
	reversedByEntryId: string | null
	/** The corrective entries with the source reclass that move an amount of this entry to another account. */
	reclassedBy: { id: string; sequence: number; postingDate: string }[]
	postedBy: { id: string; name: string }
	document: DocumentRef | null
	lines: {
		id: string
		accountId: string
		accountName: string
		amount: string
		coding: Record<string, string>
		document: DocumentRef | null
	}[]
	codingChanges: {
		lineId: string
		dimensionId: string
		previousValue: string | null
		value: string | null
		changedAt: string
		changedBy: string
	}[]
	statementRows: {
		bankDate: string
		/** The date the bank posted the row, when the import had it. */
		postDate: string | null
		accountName: string
		description: string
		amount: string
		rowNumber: number
		fileFingerprint: string
		/** The key of the row, which a document links to. */
		sourceKey: string
		journalLineId: string
		linkedBy: string
		ruleScenarioId: string | null
		ruleKey: string | null
		ruleRevision: number | null
		codingTier: string | null
	}[]
	/** The stored files of the entry, of its statement rows, and of their statement files. */
	documents: RecordDocument[]
}

export type Settlement = 'open' | 'partial' | 'settled' | null

/** A change to a Contact, an Invoice, or a Bill: who made it, when, and the old and new values of each field that changed. */
export type RecordChange = {
	id: number
	changedAt: string
	changedBy: { id: string; name: string }
	action: 'create' | 'update' | 'delete' | 'configure'
	before: Record<string, unknown> | null
	after: Record<string, unknown> | null
}

export type InvoiceRow = {
	id: string
	number: string
	status: 'draft' | 'issued' | 'void'
	contactId: string
	contactName: string
	issueDate: string
	dueDate: string | null
	total: string
	balanceDue: string | null
	settlement: Settlement
}

export type BillRow = {
	id: string
	number: string
	status: 'draft' | 'approved' | 'void'
	contactId: string
	contactName: string
	billDate: string
	dueDate: string | null
	total: string
	balanceDue: string | null
	settlement: Settlement
}

export type ContactRow = {
	id: string
	name: string
	businessName: string | null
	email: string | null
	invoiceCount: number
	billCount: number
}

export type ListPage<Row> = { rows: Row[]; nextCursor: string | null }

/** The kinds of record that the search of the whole Books finds, in the order of its groups. */
export type SearchType = 'entry' | 'invoice' | 'bill' | 'contact' | 'document' | 'scenario'

/** A record that a search found, with the path of its page in the browser app. */
export type SearchResult = {
	type: SearchType
	id: string
	title: string
	detail: string | null
	/** The posting date, issue date, Bill date, or the date that a document or scenario was stored. */
	date: string | null
	amount: string | null
	/** The path in the app, after /ledger. */
	href: string
}

/** The first results of one kind, best first, and the count of each record of that kind that matches. */
export type SearchGroup = { type: SearchType; total: number; results: SearchResult[] }

/** The search of the whole Books: a group for each kind, in a fixed order. Documents are left out of Books with no bucket. */
export type SearchResults = { q: string; groups: SearchGroup[] }

export type Application = {
	entryId: string
	sequence: number
	postingDate: string
	type: string | null
	amount: string
}

export type InvoiceDetail = {
	id: string
	number: string
	status: InvoiceRow['status']
	contactId: string
	contactName: string
	issueDate: string
	dueDate: string | null
	currency: string
	currencyScale: number
	journalEntryId: string | null
	voidJournalEntryId: string | null
	lines: {
		id: string
		description: string
		quantity: string
		unitPrice: string
		netAmount: string
		taxAmount: string
		accountId: string
		coding: Record<string, string>
	}[]
	subtotal: string
	taxTotal: string
	total: string
	balanceDue: string | null
	settlement: Settlement
	applications: Application[]
	changes: RecordChange[]
	documents: RecordDocument[]
}

export type BillDetail = {
	id: string
	number: string
	status: BillRow['status']
	contactId: string
	contactName: string
	billDate: string
	dueDate: string | null
	currency: string
	currencyScale: number
	journalEntryId: string | null
	voidJournalEntryId: string | null
	lines: {
		id: string
		description: string
		quantity: string
		unitPrice: string
		amount: string
		accountId: string
		coding: Record<string, string>
	}[]
	total: string
	balanceDue: string | null
	settlement: Settlement
	applications: Application[]
	changes: RecordChange[]
	documents: RecordDocument[]
}

export type ContactDetail = {
	id: string
	name: string
	businessName: string | null
	email: string | null
	phone: string | null
	billingAddress: Record<string, string> | null
	tax: Record<string, string> | null
	maskedTaxId: string | null
	/** The latest 200 Invoices and Bills of the contact. */
	invoices: InvoiceRow[]
	bills: BillRow[]
	/** The number of Invoices and Bills of the contact, which can be more than the lists show. */
	invoiceCount: number
	billCount: number
	/** The balance due of every issued Invoice and every approved Bill of the contact. */
	receivable: string
	payable: string
	entryCount: number
	changes: RecordChange[]
}

export type Role = BrowserConfig['role']

/** A passkey of the person who signed in. */
export type AccountPasskey = { id: string; name: string; createdAt: string; lastUsedAt: string | null; backedUp: boolean }

/** The sign-in of the person of the session, from /ledger/api/account. */
export type AccountView = {
	person: { id: string; name: string; email: string | null }
	passkeys: AccountPasskey[]
	/** The open sessions of the person, with this one. */
	sessions: number
}

export type AccountDetail = AccountView & {
	grant: { id: string; name: string; role: Role }
	/** Whether the Books send sign-in codes by email. */
	emailCodes: boolean
	/** Whether the passkey check of the session is at most 10 minutes old. */
	passkeyCheck: boolean
}

/** A grant of access, with the person who signs in to it. */
export type AccessGrant = {
	id: string
	name: string
	kind: 'person' | 'agent'
	role: Role
	note: string | null
	grantedAt: string
	grantedBy: string | null
	grantedByName: string | null
	revokedAt: string | null
	revokedBy: string | null
	revokedByName: string | null
	revokeReason: string | null
	personId: string | null
	personName: string | null
	personEmail: string | null
}

/** An invite that no one has opened yet (still open or expired). */
export type AccessInvite = { id: string; grantId: string; name: string; role: Role; email: string | null; createdAt: string; expiresAt: string; expired: boolean }

/** The access to the Books for an owner, from /ledger/api/access. */
export type AccessView = {
	current: { id: string; name: string; kind: 'person' | 'agent'; role: Role }
	grants: AccessGrant[]
	invites: AccessInvite[]
	emailCodes: boolean
}

/** The result of an invite. The link shows once. */
export type InviteResult = { grant: AccessGrant | null; invite: { link: string; expiresAt: string } | null; emailed: boolean; emailError?: string }

/** This deployment's MCP endpoint and the signed-in person's OAuth connections. */
export type McpSettingsView = {
	endpoint: string
	/** True when this deployment URL supports OAuth (HTTPS or loopback HTTP). */
	supported: boolean
	enabled: boolean
	connections: { id: string; clientName: string; createdAt: string; expiresAt: string }[]
}

export type MailProvider = 'cloudflare' | 'resend' | 'off'

/** How the Books send email, for an owner, from /ledger/api/mail. */
export type MailView = {
	provider: MailProvider
	/** The sender address, or null when none is set. */
	from: string | null
	/** Where the provider and the address come from: a save in Settings, the environment of the Worker, or neither. */
	source: 'settings' | 'environment' | 'default'
	/** Whether the Worker has the EMAIL binding that Cloudflare sends through. */
	binding: boolean
	/** The Resend API key: saved in Settings, set in the environment, saved but unreadable since the owner token changed, or none. No response shows the key. */
	resendKey: 'saved' | 'environment' | 'unreadable' | 'none'
	/** Whether the Books can send now. */
	ready: boolean
	/** What is missing, when the Books cannot send. */
	problem: string | null
}

/** What started a recorded run of a scenario: a scenario tool, a period close, a statement import, or a check on the Scenarios page. */
export type ScenarioRunStart = 'mcp' | 'close' | 'import' | 'browser'

/** A recorded run of a scenario. */
export type ScenarioRunView = {
	ranAt: string
	startedBy: ScenarioRunStart
	/** The name of the grant of the run. */
	ranBy: string
	/** The revision of the scenario that the run checked. */
	revision: number
	passed: boolean
	failedChecks: number
}

/** A custom scenario in the list, with its latest recorded run. Reading the list runs no check. */
export type ScenarioRow = {
	id: string
	title: string
	tags: string[]
	revision: number
	updatedAt: string
	checkCount: number
	lastRun: ScenarioRunView | null
}

/** A check of a scenario in words. With no result, `actual` and `passed` are null. */
export type ScenarioCheckRow = {
	key: string
	severity: 'blocking' | 'review' | 'info'
	active: boolean
	label: string
	kind: string
	expected: string[]
	actual: string[] | null
	passed: boolean | null
	/** Read-only summary of coding instructions on a statement_rule with `code`. */
	code?: string[]
	/** The Journal Entry of the check. */
	entryId?: string
	/** The statement rows that break a statement rule, the first 50, and how many do. */
	violations?: { count: number; rows: { entryId: string; sequence: number; bankDate: string; description: string; amount: string; otherSide: string }[] }
	/** Structured items of a failing check (first 50), with total count. */
	items?: { count: number; rows: { key: string; detail?: string; accountId?: string; entryId?: string; amount?: string }[] }
}

/**
 * One scenario: its rule, its checks with the results of the latest recorded
 * run of this revision, its revisions, and its latest 20 runs.
 */
export type ScenarioDetail = {
	id: string
	title: string
	rule: string | null
	rationale: string | null
	confirmedBy: string | null
	confirmedOn: string | null
	tags: string[]
	revision: number
	updatedAt: string
	/** The name of the grant that saved this revision. */
	updatedBy: string
	checks: ScenarioCheckRow[]
	/** The run whose results the checks show, or null when no run checked this revision. */
	resultsOf: ScenarioRunView | null
	revisions: { revision: number; savedAt: string; savedBy: string; changed: string[] | null }[]
	runs: ScenarioRunView[]
}

/** A check of the scenarios that the reader asked for. Each one is a recorded run of the grant of the reader. */
export type ScenarioChecks = {
	ranAt: string
	scenarios: { id: string; revision: number; passed: boolean; failedChecks: number; checks: ScenarioCheckRow[] }[]
}
