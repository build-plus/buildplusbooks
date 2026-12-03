/**
 * Shared JSON response types for `/ledger/api/*` (consumed by both the Worker and `web/src`).
 * Monetary amounts are signed integer strings in minor units (debits positive).
 */

export type AccountClass = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'
export type Role = 'viewer' | 'bookkeeper' | 'accountant' | 'owner'
export type Settlement = 'open' | 'partial' | 'settled' | null
export type DocumentKind = 'statement_csv' | 'statement_pdf' | 'receipt' | 'source' | 'export'
export type DocumentLinkType = 'statement_file' | 'statement_balance' | 'statement_row' | 'reconciliation' | 'journal_entry' | 'invoice' | 'bill' | 'export'
export type MailProvider = 'cloudflare' | 'resend' | 'off'
export type SearchType = 'entry' | 'invoice' | 'bill' | 'contact' | 'document' | 'scenario'
export type ScenarioRunStart = 'mcp' | 'close' | 'import' | 'browser'

type GrantRef = { id: string; name: string | null }

export type BrowserConfig = {
	books: {
		name: string; currency: string; currencyScale: number; timeZone: string; fiscalYearStartMonth: number
		receivableAccountId: string | null; payableAccountId: string | null; taxPayableAccountId: string | null
		customerCreditAccountId: string | null; postedCoding: 'fixed' | 'open_periods' | 'any_period'
		reportBasis: 'accrual' | 'cash' | null; productFeedback: boolean
	} | null
	today: string
	closedThrough: string | null
	accounts: { id: string; name: string; classification: AccountClass; normalBalance: 'debit' | 'credit'; description: string | null }[]
	dimensions: { id: string; name: string }[]
	documents: { stored: boolean; maxUploadBytes: number }
	viewer: string
	role: Role
}

export type RecordDocument = {
	id: string; kind: DocumentKind; fileName: string; contentType: string; size: number; sha256: string
	storedAt: string; purged: boolean; link: { type: DocumentLinkType; id: string }
}

export type StoredDocument = {
	id: string; sha256: string; size: number; kind: DocumentKind; contentType: string; fileName: string
	storedAt: string; storedBy: GrantRef; retainUntil: string; hold: boolean
	purged: { at: string; by: string | null; reason: string | null } | null
	links: { type: DocumentLinkType; id: string; label: string | null; linkedAt: string; linkedBy: string | null }[]
}

export type DocumentPage = { documents: StoredDocument[]; nextCursor: string | null }

export type UploadState = {
	id: string; kind: DocumentKind; fileName: string; contentType: string; size: number
	status: 'waiting' | 'receiving' | 'stored' | 'failed' | 'expired'; bytesReceived: number
	documentId: string | null; failure: string | null; createdAt: string; expiresAt: string; finishedAt: string | null
	requestedBy: GrantRef
}

export type UploadTicket =
	| { stored: true; document: StoredDocument }
	| { stored: false; uploadId: string; method: 'PUT'; uploadUrl: string; headers: Record<string, string>; expiresAt: string }

export type StoredExportRow = {
	id: string; kind: 'csv' | 'year_end'; fileName: string; status: 'building' | 'stored' | 'failed'
	parameters: Record<string, unknown>; close: { id: string; periodEnd: string; reopenedAt: string | null }
	journalLines: number; rowsWritten: number; expectedRows: number | null
	document: { id: string; sha256: string | null; size: number | null; purged: boolean } | null
	failure: string | null; startedAt: string; startedBy: GrantRef; finishedAt: string | null
}

export type DocumentRef =
	| { kind: 'invoice' | 'bill' | 'entry' | 'reclass' | 'contact'; id: string; label: string | null }
	| { kind: 'bank'; id: string; label: null }
	| { kind: 'other'; id: string; type: string; label: null }

type EntryBase = {
	id: string; sequence: number; postingDate: string; eventDate: string | null; memo: string | null
	contactId: string | null; contactName: string | null; document: DocumentRef | null
	reversesEntryId: string | null; reversedByEntryId: string | null
}

export type LedgerRow = EntryBase & {
	debit: string; credit: string; debitAccounts: string[]; creditAccounts: string[]
	lineCount: number; coding: Record<string, string[]>; balance: string | null
}

export type LedgerPage = { rows: LedgerRow[]; nextCursor: string | null }
export type LedgerSummary = { count: number; debit: string; credit: string; openingBalance: string | null; closingBalance: string | null; latest: string | null }

export type EntryDetail = EntryBase & {
	recordedAt: string
	reclassedBy: { id: string; sequence: number; postingDate: string }[]
	postedBy: { id: string; name: string }
	lines: { id: string; accountId: string; accountName: string; amount: string; coding: Record<string, string>; document: DocumentRef | null }[]
	codingChanges: { lineId: string; dimensionId: string; previousValue: string | null; value: string | null; changedAt: string; changedBy: string }[]
	statementRows: {
		bankDate: string; postDate: string | null; accountName: string; description: string; amount: string
		rowNumber: number; fileFingerprint: string; sourceKey: string; journalLineId: string; linkedBy: string
		ruleScenarioId: string | null; ruleKey: string | null; ruleRevision: number | null; codingTier: string | null
	}[]
	documents: RecordDocument[]
}

export type RecordChange = {
	id: number; changedAt: string; changedBy: { id: string; name: string }
	action: 'create' | 'update' | 'delete' | 'configure'
	before: Record<string, unknown> | null; after: Record<string, unknown> | null
}

export type Application = { entryId: string; sequence: number; postingDate: string; type: string | null; amount: string }

type TradeDocRowBase<Status extends string> = {
	id: string; number: string; status: Status; contactId: string; contactName: string
	dueDate: string | null; total: string; balanceDue: string | null; settlement: Settlement
}
type TradeDocLineBase = { id: string; description: string; quantity: string; unitPrice: string; accountId: string; coding: Record<string, string> }
type TradeDocDetailExtra = {
	currency: string; currencyScale: number; journalEntryId: string | null; voidJournalEntryId: string | null
	applications: Application[]; changes: RecordChange[]; documents: RecordDocument[]
}

export type InvoiceRow = TradeDocRowBase<'draft' | 'issued' | 'void'> & { issueDate: string }
export type BillRow = TradeDocRowBase<'draft' | 'approved' | 'void'> & { billDate: string }
export type InvoiceDetail = InvoiceRow & TradeDocDetailExtra & {
	lines: (TradeDocLineBase & { netAmount: string; taxAmount: string })[]
	subtotal: string; taxTotal: string
}
export type BillDetail = BillRow & TradeDocDetailExtra & {
	lines: (TradeDocLineBase & { amount: string })[]
}

export type ContactRow = { id: string; name: string; businessName: string | null; email: string | null; invoiceCount: number; billCount: number }
export type ContactDetail = ContactRow & {
	phone: string | null; billingAddress: Record<string, string> | null; tax: Record<string, string> | null
	maskedTaxId: string | null; invoices: InvoiceRow[]; bills: BillRow[]
	receivable: string; payable: string; entryCount: number; changes: RecordChange[]
}

export type ListPage<Row> = { rows: Row[]; nextCursor: string | null }
export type SearchResult = { type: SearchType; id: string; title: string; detail: string | null; date: string | null; amount: string | null; href: string }
export type SearchGroup = { type: SearchType; total: number; results: SearchResult[] }
export type SearchResults = { q: string; groups: SearchGroup[] }

export type AccountPasskey = { id: string; name: string; createdAt: string; lastUsedAt: string | null; backedUp: boolean }
export type AccountView = { person: { id: string; name: string; email: string | null }; passkeys: AccountPasskey[]; sessions: number }
export type AccountDetail = AccountView & { grant: { id: string; name: string; role: Role }; emailCodes: boolean; passkeyCheck: boolean }

export type AccessGrant = {
	id: string; name: string; kind: 'person' | 'agent'; role: Role; note: string | null
	grantedAt: string; grantedBy: string | null; grantedByName: string | null
	revokedAt: string | null; revokedBy: string | null; revokedByName: string | null; revokeReason: string | null
	personId: string | null; personName: string | null; personEmail: string | null
}
export type AccessInvite = { id: string; grantId: string; name: string; role: Role; email: string | null; createdAt: string; expiresAt: string; expired: boolean }
export type AccessView = { current: { id: string; name: string; kind: 'person' | 'agent'; role: Role }; grants: AccessGrant[]; invites: AccessInvite[]; emailCodes: boolean }
export type InviteResult = { grant: AccessGrant | null; invite: { link: string; expiresAt: string } | null; emailed: boolean; emailError?: string }

export type McpSettingsView = {
	endpoint: string; supported: boolean; enabled: boolean
	connections: { id: string; clientName: string; createdAt: string; expiresAt: string }[]
}
export type MailView = {
	provider: MailProvider; from: string | null; source: 'settings' | 'environment' | 'default'
	binding: boolean; resendKey: 'saved' | 'environment' | 'unreadable' | 'none'; ready: boolean; problem: string | null
}

export type ScenarioRunView = { ranAt: string; startedBy: ScenarioRunStart; ranBy: string; revision: number; passed: boolean; failedChecks: number }
export type ScenarioRow = { id: string; title: string; tags: string[]; revision: number; updatedAt: string; checkCount: number; lastRun: ScenarioRunView | null }
export type ScenarioCheckRow = {
	key: string; severity: 'blocking' | 'review' | 'info'; active: boolean; label: string; kind: string
	expected: string[]; actual: string[] | null; passed: boolean | null; code?: string[]; entryId?: string
	violations?: { count: number; rows: { entryId: string; sequence: number; bankDate: string; description: string; amount: string; otherSide: string }[] }
	items?: { count: number; rows: { key: string; detail?: string; accountId?: string; entryId?: string; amount?: string }[] }
}
export type ScenarioDetail = {
	id: string; title: string; rule: string | null; rationale: string | null; confirmedBy: string | null; confirmedOn: string | null
	tags: string[]; revision: number; updatedAt: string; updatedBy: string; checks: ScenarioCheckRow[]
	resultsOf: ScenarioRunView | null
	revisions: { revision: number; savedAt: string; savedBy: string; changed: string[] | null }[]
	runs: ScenarioRunView[]
}
export type ScenarioChecks = {
	ranAt: string
	scenarios: { id: string; revision: number; passed: boolean; failedChecks: number; checks: ScenarioCheckRow[] }[]
}
