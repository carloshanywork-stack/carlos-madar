# MADAR V3 payroll calculation draft

This module implements the calculation rules in MADAR-V3-MASTER-PLAN.md §08 using integer piasters. It is a pure calculation layer; it does not create payroll records, treasury transactions, or employee history.

## Inputs and calculation

- The caller supplies the monthly salary snapshot and its `salaryVersion`. Changing salary later does not rewrite an already calculated result.
- Month basis is 30 days. Attendance is represented in half-day units. A start date on day 31 returns `needs_review` until the admin supplies a manual entitlement.
- Entitled pay = monthly salary × entitled half-days ÷ 60.
- Absence deduction = monthly salary × absent half-days ÷ 60.
- Overtime = monthly salary × whole overtime hours ÷ 270.
- Net before advances = entitled pay − absence deduction + overtime + fixed bonus − cash deductions.
- Each fractional component rounds to the nearest piaster, with half a piaster rounded up. The module reports the integer component amounts used by the final sum.
- If absence exceeds the entitlement, or cash deductions alone exceed the earned base after absence, the result stops at `needs_review`; bonus and overtime do not hide that condition.
- Advances are applied up to the positive net amount. Any remainder carries forward. This step records no cash movement.

## Partial salary payments

`applyPayrollPayment` is a deterministic reducer for a caller that already holds the payroll result and payment history. Each operation ID can appear once; a retry with the same amount returns the existing state, and changing its amount is rejected. It rejects amounts above the remaining cash due or the supplied treasury balance. The database-backed payroll cycle, ledger posting, and treasury reservation remain unimplemented.

## Synthetic acceptance examples

- EGP 6,000 monthly, 30 entitled days, 1.5 absent days, 9 overtime hours, EGP 300 bonus and EGP 100 deduction yields EGP 6,100 before advances.
- Starting on day 15 with 16 entitled days yields EGP 3,200 before adjustments.
- A EGP 7,000 advance balance against EGP 6,100 net applies EGP 6,100, carries EGP 900, and creates no cash due.
- An EGP 6,000 cash due may be paid in EGP 2,000, EGP 1,500 and EGP 2,500 installments.

These examples are synthetic and do not prove integration with the accounting ledger or production salary records.
