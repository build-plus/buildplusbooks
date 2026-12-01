/**
 * The JSON that the read-only Ledger in the browser reads from /ledger/api.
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
	} | null
	/** The current day of the Books in their time zone: YYYY-MM-DD. */
	today: string
	closedThrough: string | null
	accounts: { id: string; name: string; classification: AccountClass; normalBalance: 'debit' | 'credit'; description: string | null }[]
	dimensions: { id: string; name: string }[]
	/** The name of the grant whose token opened this session, or null for the view token. */
	viewer: string | null
	/** The role of that grant, or null for the view token. An accountant or an owner changes the settings. */
	role: 'viewer' | 'bookkeeper' | 'accountant' | 'owner' | null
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
		accountName: string
		description: string
		amount: string
		rowNumber: number
		fileFingerprint: string
		/** The key of the row, which a document links to. */
		sourceKey: string
		journalLineId: string
		linkedBy: string
	}[]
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
