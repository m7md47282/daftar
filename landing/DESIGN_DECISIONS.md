# Trenaza — design decisions

**Direction.** Quiet, typographic, ledger-precise. The product is an accountant you talk to, so the page shows that accountant at work instead of describing features. Light gray paper, black ink, white surfaces. The brand green (#07E05F) is a *signal*, never paint: the typing caret, a completed step, the "live" dot. That restraint is what makes it read as trustworthy rather than "AI".

**Signature.** The hero desk: a sentence types itself («بعت لمؤسسة النور…»), the agent's steps tick off, and a real double-entry journal appears (account / debit / credit, monospaced numbers). It cycles sale → expense awaiting approval → question. This is the only motion on the page besides a one-time quiet reveal of sections. `prefers-reduced-motion` shows the final state with no animation.

**Type.** Alexandria (display — geometric, close to the lowercase wordmark), IBM Plex Sans Arabic (body), IBM Plex Mono (amounts, tabular). Headlines are two lines: a black statement, then a gray continuation.

**Layout.** Sections are separated by hairlines, not backgrounds. Lists are ledgers (rule lines, two columns), never icon cards. Pill buttons in ink; one outline variant.

**Brand assets.** `landing/brand/` and `web/public/brand/`: wordmark.svg (currentColor), icon.svg (black square, green t), icon_green.svg (green square, navy t), arabic.svg (currentColor). Source: trenaza-logo.pdf.

**What to avoid (specific to Trenaza).**
- Black hero + neon green everywhere — reads as crypto/fintech hype, not an accountant.
- Feature cards with line icons, "powered by AI" sparkles, robot or brain imagery, gradient blobs.
- Green text on white (fails contrast); use #057A37 if green text is ever needed on light.
- Fake dashboards and invented metrics ("10x faster"). Show real accounting artifacts: an invoice, a journal entry, an aging list.
- Claiming «معتمد من الهيئة» before ZATCA approval — say «متوافق» / «مزوّد خدمات الفوترة الإلكترونية».
