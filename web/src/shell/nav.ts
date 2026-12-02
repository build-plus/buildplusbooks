import { BookOpen, ClipboardCheck, Download, FileText, Paperclip, ReceiptText, Settings, Users } from 'lucide-react'

export type NavItem = { to: string; label: string; icon: typeof BookOpen; end?: boolean }

/** The records of the Books, then the pages that keep, export, check, and set them up. */
export const NAV: NavItem[][] = [
	[
		{ to: '/', label: 'Ledger', icon: BookOpen, end: true },
		{ to: '/invoices', label: 'Invoices', icon: FileText },
		{ to: '/payables', label: 'Payables', icon: ReceiptText },
		{ to: '/contacts', label: 'Contacts', icon: Users },
	],
	[
		{ to: '/documents', label: 'Documents', icon: Paperclip },
		{ to: '/exports', label: 'Exports', icon: Download },
		{ to: '/scenarios', label: 'Scenarios', icon: ClipboardCheck },
		{ to: '/settings', label: 'Settings', icon: Settings },
	],
]
