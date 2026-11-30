-- The basis on which the owner files taxes and reads reports: 'accrual' or
-- 'cash'. NULL until the owner gives it. It is context for agents and people:
-- a report uses accrual unless the request names a basis.
ALTER TABLE books ADD COLUMN report_basis TEXT CHECK (report_basis IN ('accrual', 'cash'));
