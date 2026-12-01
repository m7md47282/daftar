-- A purchase invoice line may carry its own domestic tax treatment (spec 2026-10-21 D06): the rule and its version, the
-- tax point, category, base, amount, reason and deductible share, kept as the line's snapshot. Import and reverse
-- charge stay invoice-level treatments with their declaration evidence.
alter table purchasing_document_lines add column tax_snapshot jsonb;
