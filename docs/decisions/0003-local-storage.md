# ADR 0003 · Local artifact and metadata storage

Accepted for E01.

Use Node 24's bundled `node:sqlite` for the local metadata index. Its API is a release candidate on this Node line, so its use is confined to the storage package and covered by integration tests. Temporal stores live execution state in its own database. The harness stores registrations and artifact references in `metadata.sqlite`.

A repository registration refers to a canonical Git working tree path. Its ID is the SHA-256 of that path, and a unique path constraint makes retries idempotent. Moving the working tree produces a new registration. Registration requires no Git remotes or credentials.

Store artifact bytes under their content hash. Use a temporary file followed by an atomic link to publish the completed blob before inserting its reference. A feature ID and artifact name identify an immutable reference. The same ID and content can be retried, conflicting content is rejected, and reads verify the blob hash. A retry can index a previously published blob after an interrupted index write. Conflicting concurrent writes or interrupted writes can leave unreferenced blobs, which are safe to retain. Cleanup can be added separately.

The data root is intended for a single trusted local user. Back up both the blob directory and the metadata database, which maps artifact names to blobs. The store expects callers to prepare evidence before saving it, including redaction where required. Keep harness data outside target repositories and outside any writable agent mount. File permissions set on newly created paths help keep local data private. Enforcement of the agent isolation boundary belongs to later work.
