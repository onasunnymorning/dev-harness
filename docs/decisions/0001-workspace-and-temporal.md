# ADR 0001 · Workspace and local Temporal

Accepted for E01.

Use a private pnpm workspace with TypeScript project references. Keep shared contracts and storage in packages and expose the CLI through `pnpm dh`. Pin Node 24, pnpm, and the direct dependencies, with transitive versions recorded in the lockfile. Use Vitest for contract and integration checks. Package lifecycle scripts are disabled for this workspace.

Start the Temporal CLI's development server on loopback with a persistent SQLite file under the harness home. Use the Temporal TypeScript client to verify persistent server behavior. The smoke test intentionally leaves the probe on an unpolled task queue so it can inspect the same pending execution after server restart. Feature workflows, activity execution, and worker recovery belong to E02.

The pinned Node release is in Temporal's documented support range. The development server can run on the host without Docker. The local server is intended for development.
