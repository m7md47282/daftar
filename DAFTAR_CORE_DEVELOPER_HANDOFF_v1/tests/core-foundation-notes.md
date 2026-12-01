# Independent foundation probes — design and interpretation

Suite: `core-foundation.test.ts`, 31 independently identified cases `NF-01`–`NF-31`; expected contracts in `core-foundation-cases.json`. Prefix NF distinguishes this suite from fabric's CF cash-flow identifiers. These files are outside the application repository and were written before execution. Syntax and JSON parsing were checked without executing the product or opening a database.

The existing phase-one findings supply the hypotheses; this suite adds independent positive controls and negative integration probes. It does not claim that counting these cases expands or reruns the original 39 acceptance tests. Product template accounts are merely synthetic setup, not an oracle imported from the fabric bundle. All money expectations are decimal strings or literal integer strings; no expected result is read from a prior product run.

The most diagnostic negative cases are:

| Case | Hypothesis and expected rejection | Interpretation if it fails |
|---|---|---|
| NF-12 / NF-13 | Classification-only patches cannot contradict parent or children under Daftar's own same-class tree contract | Foundation tree consistency defect, corresponding to phase-one F14 |
| NF-18 | Internal BigInt input follows the same negative/maximum validation rules as text input | Parser contract defect; BigInt is not a JSON transport type. A returned invalid BigInt does not itself prove a successful journal SQL bypass; schema line checks are separate |
| NF-19 | A numeric JSON amount beyond exact cent precision must be refused | Both debit and credit carry the rounded numeric value so balance validation cannot expose the lost halala; corresponds to F13 |
| NF-20 | `strictHalala` must protect its Number integer boundary | Actual helper boundary defect, corresponding to F13; this is not a complete invoice/trader-document test |
| NF-24 | Balanced extra lines cannot be appended after a committed journal | Whole-event immutability gap even if UPDATE and DELETE triggers work; corresponds to F10 |
| NF-25 | Header without lines cannot commit | Completeness protection missing at application database-role boundary; corresponds to F10 |
| NF-26 | New raw balanced journal lines cannot disagree with header date/purpose | Denormalized financial report fields lack DB coherence protection; part of F10 |
| NF-28 | Linked reversal must mirror original party and cost center as well as account/amount | Full GL reversal can leave original subsidiary debit and post credit to another party; corresponds to F15 |
| NF-29 | Ordinary direct journal records authenticated creator, without invented supplied creator metadata | Core trusted-caller boundary permits spoofing. Exposure from HTTP bodies is separately assessed; legitimate draft creator preservation is a different internal operation, corresponding to F17 |
| NF-30 | Application role cannot edit/erase `entry.post` audit evidence | Journal may stay immutable while provenance is mutable; corresponds to F11 |

The SQL probes use the actual nonsuperuser product database role under valid company context, with no administrative mutation. The independent administrator connection is read-only and only observes state after application transactions commit. Findings at this layer are defense-depth findings; they do not establish SQL injection, leaked DB credentials or an unauthenticated user route. Fabric checklist L01 explicitly acknowledges its own partial database defenses, so these failures do not make the reference a certified safer alternative.

NF-22 deliberately expects two postings when the caller repeats an unkeyed direct journal request. It documents the current contract and its replay limitation, rather than manufacturing a failed accounting requirement. NF-21 proves keyed behavior separately, including conflict refusal and company-scoped keys. Concurrency is handled by the separate race suite.

NF-31's independent continuous-ledger arithmetic is 1000.00 founding opening less 10.25 prior-year expense = 989.75 next-year cash opening; plus 5.50 new-year cash = 995.25 cash closing. Since the expense account is still in the raw continuous ledger, total debit trial opening is 989.75 + 10.25 = 1000.00 against equity credit 1000.00. New-year trial closing sides are both 1005.50. This adopts Daftar's announced continuous-ledger contract and does not prescribe it to alternative annual-carry architectures.

No expected value should be changed merely because a negative case exposes a product defect. Permitted suite correction is limited to an actual fixture/adapter/test bug, which must be recorded separately from first-run product failures.
