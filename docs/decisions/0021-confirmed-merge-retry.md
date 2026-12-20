# ADR 0021 · Allow one retry after a confirmed simulated merge rejection

Implemented and awaiting review. This extends [ADR 0013](0013-integration-approval-and-merge.md).

Keep the operation ID and original write-ahead intent for a merge. The loopback GitHub fixture can confirm a rejection when it stops the request before calling Git. Its response identifies the operation and dispatch attempt. The host verifies this response and archives the rejection with the hash of that attempt's intent. An unmarked HTTP error, a Git command failure, and a lost response leave the outcome unresolved.

E08 offers one retry through the existing decision command after a confirmed first rejection. The operator authorizes the current blocked report by hash. The Activity verifies the recorded decision, the rejected attempt, and the original approval. Under the operation lock it reconciles any receipt, then rechecks the plan, policy, head, base, integration evidence, PR readiness, branch protection, and required CI before dispatch. The retry uses the same operation ID and a separate write-ahead intent. It uses remaining active time without consuming a code repair cycle.

Recovery reads the receipt before considering a new submission. A crash after writing either intent can leave the outcome unresolved. Recovery may archive a matching receipt for either dispatch. A second rejection exhausts the retry allowance. A legacy intent with no verified outcome stays unresolved.

Each distinct blocked merge outcome has an immutable report. Reprocessing an identical outcome reuses its reference, and earlier reports remain available after later blocks or a successful retry. The workflow change is versioned for replay. The retry protocol belongs to the loopback mock and disposable repositories.
